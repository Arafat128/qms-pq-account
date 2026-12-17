import { describe, expect, it } from "vitest";
import { encodeFunctionData, getAddress, hexToBytes, toHex, type Address, type Hex } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { CoreError } from "../src/errors.ts";
import { ACCOUNT_ABI, nonceForLeaf, userOpHash, type UserOperationV07 } from "../src/userop.ts";
import { WALLET_LMS, WALLET_LMOTS, buildTree, lmsSignAt, treeRoot } from "../src/lms.ts";
import { CANCEL_ONLY_LEAVES_START, NORMAL_LEAVES, PROPOSE_CALL_GAS, PROPOSE_PREVERIFICATION_GAS, VERIFICATION_GAS_PROPOSE } from "../src/constants.ts";
import { rotationOpsKey } from "../src/rotops.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };
const rnd = (n: number) => { const b = new Uint8Array(n); crypto.getRandomValues(b); return b; };
const FOREIGN = { I: ("0x" + "11".repeat(16)) as Hex, root: ("0x" + "22".repeat(32)) as Hex };
const proposeData = (k: { I: Hex; root: Hex }) => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "proposeKeyRotation", args: [k.I, k.root] });
const cancelData = () => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "cancelKeyRotation" });
const leafOf = (op: UserOperationV07) => Number((op.nonce >> 64n) & 0xffffffffn);
const activeKey = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active");
const CANCEL_ONLY = Array.from({ length: 8 }, (_, i) => CANCEL_ONLY_LEAVES_START + i);

async function setup() {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { dailyLimitWei: 10n ** 17n });
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  await w.planRotation(a.id);
  const backup = await w.exportBackup(PASS2);
  const k = activeKey(w, a.id);
  const key = { I: k.I as Hex, seed: new Uint8Array(k.seed) };
  return { net, storage, w, a, backup, key, acct: net.accounts.get(getAddress(a.address) as Address)! };
}

/** Someone holding a copy of a key signs leaf q and submits it directly, bypassing the wallet. */
async function thief(net: FakeNet, key: { I: Hex; seed: Uint8Array; tree?: any }, a: any, q: number, callData: Hex, epoch = 0n) {
  const I = hexToBytes(key.I);
  const op: UserOperationV07 = {
    sender: a.address, nonce: nonceForLeaf(epoch, q), callData, signature: "0x",
    callGasLimit: 60_000n, verificationGasLimit: 320_000n, preVerificationGas: 60_000n, maxFeePerGas: net.maxFee, maxPriorityFeePerGas: net.maxFee,
  };
  key.tree ??= buildTree(I, key.seed, WALLET_LMS, WALLET_LMOTS);
  op.signature = toHex(lmsSignAt(I, key.seed, key.tree, q, hexToBytes(userOpHash(op, 19480)), WALLET_LMS, WALLET_LMOTS, 4));
  (net as any).__thief = true;
  try { return await net.send(op); } finally { (net as any).__thief = false; }
}

const freeCancelOnly = async (net: FakeNet, a: any) => (await net.leafUsage(a.address, 0n, CANCEL_ONLY)).map((u, i) => (!u ? CANCEL_ONLY[i] : -1)).filter((q) => q >= 0);

describe("R4-01: a cancel that lost a race or is pending is resent, not replaced", () => {
  it("front-running thief (owner op accepted, then dropped after the thief's cancel lands): the owner signs one leaf and keeps resending it; the thief cannot finalize", async () => {
    const { net, storage, a, key, acct } = await setup();
    const tSeed = rnd(32), tI = rnd(16), tTree = buildTree(tI, tSeed, WALLET_LMS, WALLET_LMOTS);
    const tk = { I: toHex(tI) as Hex, root: toHex(treeRoot(tTree)) as Hex };
    await thief(net, key, a, NORMAL_LEAVES, proposeData(FOREIGN));
    await thief(net, key, a, 1023, cancelData());   // D-01 setup: a relaunched wallet's counter jumps past 1023
    let prop = NORMAL_LEAVES + 1;
    await thief(net, key, a, prop++, proposeData(tk));
    const realSend = net.send.bind(net);
    const ownerSends: { leaf: number; hash: string }[] = [];
    const thiefCancels: number[] = [];
    let frontRun = 4;
    net.send = async (op) => {
      if ((net as any).__thief || op.callData !== cancelData()) return realSend(op);
      ownerSends.push({ leaf: leafOf(op), hash: userOpHash({ ...op, signature: "0x" }, 19480) });
      if (frontRun <= 0) return realSend(op);
      frontRun--;
      net.dropNext = 1;
      const h = await realSend(op);                                  // accepted into the mempool...
      const owned = ownerSends.map((s) => s.leaf);
      const free = (await freeCancelOnly(net, a)).filter((q) => !owned.includes(q));
      const tq = free.length ? free[0] : 900 + thiefCancels.length;
      await thief(net, key, a, tq, cancelData()); thiefCancels.push(tq);   // ...the thief's cancel lands first, the owner's op is dropped
      await thief(net, key, a, prop++, proposeData(tk));                  // and the thief proposes the takeover key again
      return h;
    };
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await w2.cancelRotation(a.id));
    expect(results.map((r) => r.status)).toEqual(["pending", "pending", "pending", "pending"]);
    expect(results.slice(1).every((r) => r.rebroadcast === true)).toBe(true);
    expect(new Set(ownerSends.map((s) => s.leaf)).size).toBe(1);
    expect(new Set(ownerSends.map((s) => s.hash)).size).toBe(1);
    expect(acct.pending?.root).toBe(tk.root.toLowerCase());
    const last = await w2.cancelRotation(a.id);
    expect(last).toMatchObject({ status: "included", rebroadcast: true, leaf: ownerSends[0].leaf });
    expect(acct.pending).toBeNull();
    expect(await freeCancelOnly(net, a)).not.toHaveLength(0);
    net.now += 3 * 86400;
    const fin = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "finalizeKeyRotation", args: [tk.root] });
    await expect(thief(net, { I: tk.I, seed: tSeed, tree: tTree }, a, 0, fin, 1n)).rejects.toThrow();
    expect(acct.epoch).toBe(0n);
    expect(net.reuse).toEqual([]);
  }, 240_000);

  it("D-05: seven cancels while the bundler is unreachable bind one leaf; the next call resends it and it lands", async () => {
    const { net, storage, a, key, acct } = await setup();
    await thief(net, key, a, NORMAL_LEAVES, proposeData(FOREIGN));
    await thief(net, key, a, 1023, cancelData());
    await thief(net, key, a, NORMAL_LEAVES + 1, proposeData(FOREIGN));
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    const realSend = net.send.bind(net);
    const leaves: number[] = [];
    net.send = async (op) => { leaves.push(leafOf(op)); throw new TypeError("fetch failed"); };
    for (let i = 0; i < 7; i++) expect(await w2.cancelRotation(a.id)).toMatchObject({ status: "pending" });
    expect(leaves).toHaveLength(7);
    expect(new Set(leaves).size).toBe(1);
    net.send = realSend;
    const r = await w2.cancelRotation(a.id);
    expect(r).toMatchObject({ status: "included", rebroadcast: true, leaf: leaves[0] });
    expect(acct.pending).toBeNull();
    expect(net.reuse).toEqual([]);
  }, 120_000);

  it("a tampered stored op is never resent and never causes a second signature on its leaf", async () => {
    const { net, storage, w, a, acct } = await setup();
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    net.dropNext = 1;
    const r1 = await w.cancelRotation(a.id);
    expect(r1.status).toBe("pending");
    const k = rotationOpsKey(activeKey(w, a.id).root.slice(2));
    const rec = JSON.parse((await storage.get(k))!);
    rec.ops[0].op.callGasLimit = "999999";
    await storage.set(k, JSON.stringify(rec));
    const r2 = await w.cancelRotation(a.id);
    expect(r2.status).toBe("included");
    expect(r2.rebroadcast).toBeUndefined();
    expect(r2.leaf).not.toBe(r1.leaf);
    expect(net.reuse).toEqual([]);
  });

  it("R5 review (LOW-9): a stored cancel that pays less than the current price is resent unchanged, never replaced on its own", async () => {
    const { net, w, a, acct } = await setup();
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    net.dropNext = 1;
    const r1 = await w.cancelRotation(a.id);
    net.maxFee *= 2n;
    const real = net.send.bind(net);
    const { BundlerRejection } = await import("../src/errors.ts");
    const sent = net.sent.length;
    // An unclear refusal: the stored op stays pending, nothing new is signed.
    net.send = async (op) => { if (op.maxFeePerGas < net.maxFee) throw new Error("maxFeePerGas too low: underpriced"); return real(op); };
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "pending", leaf: r1.leaf, userOpHash: r1.userOpHash, rebroadcast: true });
    // A definite fee refusal: FEE_CHANGED, still nothing new signed.
    net.send = async (op) => { if (op.maxFeePerGas < net.maxFee) throw new BundlerRejection("maxFeePerGas too low: underpriced", -32602); return real(op); };
    expect(await code(w.cancelRotation(a.id))).toBe("FEE_CHANGED");
    expect(net.sent.length).toBe(sent);
    net.send = real;
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included", leaf: r1.leaf, userOpHash: r1.userOpHash, rebroadcast: true });
    expect(net.reuse).toEqual([]);
  });

  it("with the owner's consent (allowNewLeaf) an underpriced stored cancel is replaced on another leaf with a note", async () => {
    const { net, w, a, acct } = await setup();
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    net.dropNext = 1;
    const r1 = await w.cancelRotation(a.id);
    net.maxFee *= 2n;
    const r2 = await w.cancelRotation(a.id, { allowNewLeaf: true });
    expect(r2.status).toBe("included");
    expect(r2.leaf).not.toBe(r1.leaf);
    expect(r2.warning).toMatch(/pays less than the bundler's current price/);
    expect(net.reuse).toEqual([]);
  });

  it("a refused resend while nothing is pending any more signs nothing", async () => {
    const { net, w, a, acct } = await setup();
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    net.dropNext = 1;
    await w.cancelRotation(a.id);
    const realSend = net.send.bind(net);
    const before = net.sent.length;
    net.send = async (op) => { acct.pending = null; throw new CoreError("BUNDLER", "AA24 signature error"); };
    expect(await code(w.cancelRotation(a.id))).toBe("INVALID_INPUT");
    net.send = realSend;
    expect(net.sent.length).toBe(before);
    expect(net.reuse).toEqual([]);
  });
});

describe("R4-02: propose does not depend on a gas estimate", () => {
  it("proposes with fixed limits even when the bundler's estimate reverts with RotationNotRecorded", async () => {
    const { net, w, a } = await setup();
    let estimates = 0;
    net.estimate = async () => { estimates++; throw new CoreError("BUNDLER", "UserOperation reverted during simulation with reason: 0x4bd042b4"); };
    const r = await w.executeRotation(a.id);
    expect(r.phase).toBe("proposed");
    expect(estimates).toBe(0);
    const op = net.sent.at(-1)!;
    expect(op.callGasLimit).toBe(PROPOSE_CALL_GAS);
    expect(op.verificationGasLimit).toBe(VERIFICATION_GAS_PROPOSE);
    expect(op.preVerificationGas).toBe(PROPOSE_PREVERIFICATION_GAS);
  });
});

describe("C3 / C6 / C7: pending rotation results", () => {
  it("C3: a reply with a different userOpHash is not a hard error when the op lands", async () => {
    const { net, w, a } = await setup();
    const real = net.send.bind(net);
    net.send = async (op) => { await real(op); return ("0x" + "ab".repeat(32)) as Hex; };
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 7n });
    expect(r.status).toBe("included");
  });

  it("C3: a different userOpHash and no receipt is pending with a warning", async () => {
    const { net, w, a } = await setup();
    net.dropNext = 1;
    const real = net.send.bind(net);
    net.send = async (op) => { await real(op); return ("0x" + "ab".repeat(32)) as Hex; };
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 7n });
    expect(r.status).toBe("pending");
    expect(r.warning).toMatch(/different userOpHash/);
  });

  it("C6: a propose without a receipt is propose-pending; the next call resends the same proposal on the same leaf", async () => {
    const { net, w, a, acct } = await setup();
    net.dropNext = 1;
    const r1 = await w.executeRotation(a.id);
    expect(r1.phase).toBe("propose-pending");
    expect(r1.send?.status).toBe("pending");
    expect(acct.pending).toBeNull();
    const r2 = await w.executeRotation(a.id);
    expect(r2.phase).toBe("proposed");
    expect(r2.send).toMatchObject({ status: "included", rebroadcast: true, leaf: r1.send!.leaf, userOpHash: r1.send!.userOpHash });
    expect(net.reuse).toEqual([]);
  });

  it("C7: executeRotation during finalize-pending resends the stored finalize instead of signing a second one", async () => {
    const { net, w, a } = await setup();
    await w.exportBackup(PASS2);
    expect((await w.executeRotation(a.id)).phase).toBe("proposed");
    net.now += 172800;
    net.dropNext = 1;
    const r1 = await w.executeRotation(a.id);
    expect(r1.phase).toBe("finalize-pending");
    const r2 = await w.executeRotation(a.id);
    expect(r2.phase).toBe("finalized");
    expect(r2.send).toMatchObject({ rebroadcast: true, leaf: r1.send!.leaf, userOpHash: r1.send!.userOpHash });
    expect(net.reuse).toEqual([]);
  }, 120_000);
});

describe("R4-09: cancel-only leaves below the counter", () => {
  it("R5-1: each install walks free, never-bound leaves in its own fixed order, so two installs start on different leaves", async () => {
    const { net, w, a, key } = await setup();
    await thief(net, key, a, NORMAL_LEAVES, proposeData(FOREIGN));
    await thief(net, key, a, 1023, cancelData());
    const st = { root: "ab".repeat(32), epoch: 0, next: 1024, seq: 1, signed: { 1017: "ab".repeat(32) } as Record<number, string> };
    const pick = () => (w as any).pickCancelLeaf(a.address, 0, st) as Promise<number>;
    const first = await pick();
    expect([1016, 1018, 1019, 1020, 1021, 1022]).toContain(first);
    for (let i = 0; i < 5; i++) expect(await pick()).toBe(first);
    // Other installs (fresh install ids) start elsewhere often enough: over 24 installs at least 3 distinct first picks.
    const firsts = new Set<number>([first]);
    for (let i = 0; i < 24; i++) {
      (w as any).s.data.installId = Array.from({ length: 32 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
      firsts.add(await pick());
    }
    for (const q of firsts) expect([1016, 1018, 1019, 1020, 1021, 1022]).toContain(q);
    expect(firsts.size).toBeGreaterThan(2);
  });
});


describe("W4-01: pending sends count toward the daily limit before signing", () => {
  const outcome = async (p: Promise<unknown>) => { try { const r = await p as any; return r?.status ?? "ok"; } catch (e) { return (e as any).code ?? String(e); } };
  async function withPending(valueWei: bigint) {
    const s = await setup();
    s.net.dropNext = 1;
    expect((await s.w.buildAndSend({ accountId: s.a.id, to: RECIPIENT, valueWei })).status).toBe("pending");
    expect(await s.w.pendingSends(s.a.id)).toHaveLength(1);
    return s;
  }

  it("refuses a second send that, together with a still-pending send, would exceed today's remaining limit", async () => {
    const { net, w, a } = await withPending(6n * 10n ** 16n);
    // 0.06 pending + 0.06 new = 0.12 > the 0.1 daily limit: nothing is signed or submitted.
    const sent = net.sent.length, used = (await w.getLeafStatus(a.id)).used;
    expect(await outcome(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 6n * 10n ** 16n }))).toBe("DAILY_LIMIT");
    expect(net.sent.length).toBe(sent);
    expect((await w.getLeafStatus(a.id)).used).toBe(used);
  });

  it("the review (estimate) reports the daily-limit problem too", async () => {
    const { w, a } = await withPending(6n * 10n ** 16n);
    expect(await outcome(w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 6n * 10n ** 16n }))).toBe("DAILY_LIMIT");
  });

  it("still allows a second send that fits within the limit together with the pending one", async () => {
    const { w, a } = await withPending(3n * 10n ** 16n);
    expect(await outcome(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 3n * 10n ** 16n }))).not.toBe("DAILY_LIMIT");
  });
});
