import { describe, expect, it } from "vitest";
import { encodeFunctionData, getAddress, hexToBytes, toHex, type Address, type Hex } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { ACCOUNT_ABI, bundlerTxGasBound, nonceForLeaf, userOpHash, type UserOperationV07 } from "../src/userop.ts";
import { WALLET_LMS, WALLET_LMOTS, buildTree, lmsSignAt } from "../src/lms.ts";
import { BUNDLER_EXECUTOR_GAS_MULTIPLIER, CANCEL_ONLY_LEAVES_START, MAX_GAS_PER_OP, NORMAL_LEAVES } from "../src/constants.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };
const FOREIGN = { I: ("0x" + "11".repeat(16)) as Hex, root: ("0x" + "22".repeat(32)) as Hex };
const FOREIGN2 = { I: ("0x" + "33".repeat(16)) as Hex, root: ("0x" + "44".repeat(32)) as Hex };
const proposeData = (k = FOREIGN) => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "proposeKeyRotation", args: [k.I, k.root] });
const cancelData = () => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "cancelKeyRotation" });
const activeKey = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active");
const used = async (net: FakeNet, a: any, q: number) => (await net.leafUsage(a.address, 0n, [q]))[0];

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

/** Someone holding a copy of the current key signs leaf q and submits it directly. */
async function thief(net: FakeNet, key: { I: Hex; seed: Uint8Array }, a: any, q: number, callData: Hex, over: Partial<UserOperationV07> = {}) {
  const I = hexToBytes(key.I);
  const op: UserOperationV07 = {
    sender: a.address, nonce: nonceForLeaf(0n, q), callData, signature: "0x",
    callGasLimit: 60_000n, verificationGasLimit: 320_000n, preVerificationGas: 60_000n,
    maxFeePerGas: net.maxFee, maxPriorityFeePerGas: net.maxFee, ...over,
  };
  const hash = userOpHash(op, 19480);
  op.signature = toHex(lmsSignAt(I, key.seed, buildTree(I, key.seed, WALLET_LMS, WALLET_LMOTS), q, hexToBytes(hash), WALLET_LMS, WALLET_LMOTS, 4));
  return net.send(op);
}

/** D-01 attack: propose on 1008, cancel its own proposal on cancel-only leaf 1023, propose again on 1009. */
async function d01Thief(net: FakeNet, key: { I: Hex; seed: Uint8Array }, a: any) {
  await thief(net, key, a, NORMAL_LEAVES, proposeData());
  await thief(net, key, a, 1023, cancelData());
  await thief(net, key, a, NORMAL_LEAVES + 1, proposeData(FOREIGN2));
}

describe("D-01: owner can still cancel after a thief spent cancel-only leaf 1023", () => {
  for (const variant of ["relaunch", "restore"] as const) {
    it(`${variant}: the cancel lands on a free leaf (B-08: an ordinary one after a relaunch, else a free cancel-only one), not KEYS_EXHAUSTED`, async () => {
      const { net, storage, a, backup, key, acct } = await setup();
      await d01Thief(net, key, a);
      expect(acct.pending).toMatchObject({ root: FOREIGN2.root });
      const w2 = newWallet(variant === "relaunch" ? storage : new MemoryStorage(), net);
      if (variant === "relaunch") await w2.unlock(PASS);
      else await w2.importBackup(backup, PASS2);
      const id = w2.listAccounts()[0].id;
      expect((await w2.getPendingRotation(id)).phase).toBe("foreign-pending");
      const r = await w2.cancelRotation(id);
      expect(r.status).toBe("included");
      if (variant === "relaunch") {
        // B-08: thief leaves 1008, 1009 and 1023 say nothing about ordinary leaves, so the counter (1) is not pushed
        // past the ordinary leaves and the cancel uses the next ordinary leaf.
        expect(r.leaf).toBe(1);
      } else {
        // R5 integration: a restore follows the same B-08 rule; only used ordinary leaves (and the backup's counter)
        // move the counter, so the cancel uses an ordinary leaf past the restore margin, not a cancel-only one.
        expect(r.leaf).toBeGreaterThan(1);
        expect(r.leaf).toBeLessThan(NORMAL_LEAVES);
      }
      expect(acct.pending).toBeNull();
      expect(net.reuse).toEqual([]);
    });
  }

  it("skips a cancel-only leaf that is used on chain", async () => {
    const { net, storage, a, key, acct } = await setup();
    await d01Thief(net, key, a);
    await thief(net, key, a, 1016, cancelData());
    await thief(net, key, a, NORMAL_LEAVES + 2, proposeData());
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    // No ordinary leaves left, so the cancel must come from 1016..1023.
    await (w2 as any).s.leaves.fastForward(activeKey(w2, a.id).root.slice(2), 0, NORMAL_LEAVES);
    const r = await w2.cancelRotation(a.id);
    expect(r.status).toBe("included");
    expect(r.leaf).toBeGreaterThan(1016);
    expect(r.leaf).toBeLessThan(1023);
    expect(acct.pending).toBeNull();
    expect(net.reuse).toEqual([]);
  });

  it("returns KEYS_EXHAUSTED without signing when every cancel-only leaf is used on chain", async () => {
    const { net, storage, a, acct } = await setup();
    for (let q = CANCEL_ONLY_LEAVES_START; q < 1024; q++) net.markUsed(a.address, 0n, q);
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    await (w2 as any).s.leaves.fastForward(activeKey(w2, a.id).root.slice(2), 0, NORMAL_LEAVES);
    const before = net.sent.length;
    expect(await code(w2.cancelRotation(a.id))).toBe("KEYS_EXHAUSTED");
    expect(net.sent.length).toBe(before);
  });
});

describe("B-07: bundler rejections of cancels do not exhaust cancel-only leaves", () => {
  it("a rejected cancel burns only the leaf it signed; a later call resends that stored op instead of signing more leaves", async () => {
    const { net, storage, a, key, acct } = await setup();
    await d01Thief(net, key, a);
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    const signedLeaves: number[] = [];
    const realSend = net.send.bind(net);
    let reject = true;
    net.send = async (op) => {
      if (op.callData === cancelData()) signedLeaves.push(Number((op.nonce >> 64n) & 0xffffffffn));
      if (op.callData === cancelData() && reject) throw new Error("bundler rejected the UserOp: AA24 signature error");
      return realSend(op);
    };
    // R5 review: without a chain simulator a refusal is not proof, so each new cancel stays pending (charge held).
    for (let i = 0; i < 2; i++) await code(w2.cancelRotation(a.id));
    // call 1 signs one leaf; call 2 resends it (refused again, retried while the rotation is pending), then signs one
    // more leaf: 2 bound leaves.
    const distinct = [...new Set(signedLeaves)];
    expect(signedLeaves.length).toBeGreaterThanOrEqual(3);
    expect(distinct.length).toBe(2);
    for (const q of distinct) expect(await used(net, a, q)).toBe(false);
    reject = false;
    const w3 = newWallet(storage, net);
    await w3.unlock(PASS);
    const r = await w3.cancelRotation(a.id);
    expect(r).toMatchObject({ status: "included", rebroadcast: true });
    expect(distinct).toContain(r.leaf);
    expect([...new Set(signedLeaves)].length).toBe(2);
    expect(acct.pending).toBeNull();
    expect(net.reuse).toEqual([]);
  });
});

describe("B-02: leaves a thief used stay foreign after a resync", () => {
  it("getLeafUsage reports thief leaves as foreign even after the counter jumped past them; the owner's leaves are not", async () => {
    const { net, storage, a, key, backup } = await setup();
    const exec = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: [RECIPIENT, 1n, "0x"] });
    await thief(net, key, a, 5, exec, { verificationGasLimit: 400_000n });
    await thief(net, key, a, 6, exec, { verificationGasLimit: 400_000n });
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    expect(await code(w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("FOREIGN_SIGNER");
    expect(await w2.acknowledgeForeignLeaves(a.id)).toBe(2);
    const mine = await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(mine.status).toBe("included");
    const u = await w2.getLeafUsage(a.id);
    expect(u.localNext > 6).toBe(true);
    expect(u.foreign).toEqual([5, 6]);
    expect(u.signedHere).toEqual([0, mine.leaf]);
    expect(u.usedOnChain).toEqual([0, 5, 6, mine.leaf]);
    // A device restored from a backup made after leaf 0 knows leaf 0 is its own, but not the later send from the other device.
    const w3 = newWallet(new MemoryStorage(), net);
    await w3.importBackup(backup, PASS2);
    expect((await w3.getLeafUsage(w3.listAccounts()[0].id)).foreign).toEqual([5, 6, mine.leaf]);
    expect(net.reuse).toEqual([]);
  });

  it("fails KEY_MISMATCH instead of guessing when the chain trusts a key this wallet does not hold", async () => {
    const { net, w, a, acct } = await setup();
    acct.root = FOREIGN.root; acct.I = FOREIGN.I; acct.epoch = 1n;
    expect(await code(w.getLeafUsage(a.id))).toBe("KEY_MISMATCH");
  });
});

describe("A-02: the EntryPoint deposit pays gas, never value", () => {
  const GWEI = 1_000_000_000n;
  async function deployed() {
    const s = await setup();
    const q = await s.w.estimate({ accountId: s.a.id, to: RECIPIENT, valueWei: 1n });
    return { ...s, prefund: q.maxCostWei };
  }

  it("refuses a send whose value only the deposit could cover, before signing", async () => {
    const { net, w, a } = await deployed();
    (net as any).accountFunds = async () => ({ balance: 0n, deposit: 10n ** 18n });
    const before = net.sent.length, next = (await w.getLeafStatus(a.id)).used;
    const e = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 5n * 10n ** 16n }).catch((x) => x);
    expect(e.code).toBe("INSUFFICIENT_FUNDS");
    expect(e.message).toMatch(/deposit cannot pay/);
    expect(net.sent.length).toBe(before);
    expect((await w.getLeafStatus(a.id)).used).toBe(next);
  });

  it("requires balance >= max(0, prefund - deposit) + value", async () => {
    const { net, w, a, prefund } = await deployed();
    const value = 7n * GWEI;
    const deposit = prefund / 3n;
    let balance = prefund - deposit + value - 1n;
    (net as any).accountFunds = async () => ({ balance, deposit });
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: value }))).toBe("INSUFFICIENT_FUNDS");
    balance += 1n;
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: value })).status).toBe("included");
  });

  it("a deposit larger than the prefund still leaves the value to the balance", async () => {
    const { net, w, a, prefund } = await deployed();
    let balance = 99n;
    (net as any).accountFunds = async () => ({ balance, deposit: prefund * 2n });
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 100n }))).toBe("INSUFFICIENT_FUNDS");
    balance = 100n;
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 100n })).status).toBe("included");
  });

  it("fails closed on a reader that still returns one combined number", async () => {
    const { net, w, a } = await deployed();
    (net as any).accountFunds = async () => 10n ** 18n;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("PREFUND_UNAVAILABLE");
  });
});

describe("A-02: RpcChainReader.accountFunds keeps balance and deposit apart", () => {
  it("returns eth_getBalance and EntryPoint.balanceOf separately", async () => {
    const { RpcChainReader } = await import("../src/chain.ts");
    const { encodeFunctionResult } = await import("viem");
    const { ENTRYPOINT_ABI } = await import("../src/userop.ts");
    const fetchFn = async (_u: string, init: { body: string }) => {
      const r = JSON.parse(init.body);
      const result = r.method === "eth_getBalance" ? "0x64" : encodeFunctionResult({ abi: ENTRYPOINT_ABI, functionName: "balanceOf", result: 7n });
      return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: r.id, result }) };
    };
    const c = new RpcChainReader("http://rpc.invalid", fetchFn as any);
    expect(await c.accountFunds("0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a")).toEqual({ balance: 100n, deposit: 7n });
  });
});

describe("D-02 / A-04: the prefund check fails closed and also guards cancels", () => {
  const noFunds = (net: FakeNet) => { (net as any).accountFunds = undefined; };

  it("refuses a send with PREFUND_UNAVAILABLE, without signing, when the reader has no accountFunds", async () => {
    const { net, w, a } = await setup();
    noFunds(net);
    const before = net.sent.length, next = (await w.getLeafStatus(a.id)).used;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("PREFUND_UNAVAILABLE");
    expect(net.sent.length).toBe(before);
    expect((await w.getLeafStatus(a.id)).used).toBe(next);
  });

  it("refuses a cancel with PREFUND_UNAVAILABLE, without burning a cancel leaf, when the reader has no accountFunds", async () => {
    const { net, w, a, acct } = await setup();
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    noFunds(net);
    const before = net.sent.length, next = (await w.getLeafStatus(a.id)).used;
    expect(await code(w.cancelRotation(a.id))).toBe("PREFUND_UNAVAILABLE");
    expect(net.sent.length).toBe(before);
    expect((await w.getLeafStatus(a.id)).used).toBe(next);
  });

  it("refuses an underfunded cancel (tight limits) before signing, and sends it once funded", async () => {
    const { net, w, a, acct } = await setup();
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    const tight = (320_000n + 60_000n + 60_000n) * net.maxFee;
    let funds = { balance: 0n, deposit: tight - 1n };
    (net as any).accountFunds = async () => funds;
    const before = net.sent.length, next = (await w.getLeafStatus(a.id)).used;
    const e = await w.cancelRotation(a.id).catch((x) => x);
    expect(e.code).toBe("INSUFFICIENT_FUNDS");
    expect(e.message).toMatch(/insufficient funds/);
    expect(net.sent.length).toBe(before);
    expect((await w.getLeafStatus(a.id)).used).toBe(next);
    funds = { balance: 0n, deposit: tight };
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included" });
    expect(acct.pending).toBeNull();
  });
});

describe("A-03: the prefund check counts this wallet's sends that are still pending", () => {
  it("refuses a second send while an earlier one is pending and the funds cover only one, then allows it once the first lands", async () => {
    const { net, w, a } = await setup();
    const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    const need = q.maxCostWei + 1n;
    (net as any).accountFunds = async () => ({ balance: (need * 3n) / 2n, deposit: 0n });
    net.dropNext = 1;
    const first = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(first.status).toBe("pending");
    const before = net.sent.length, next = (await w.getLeafStatus(a.id)).used;
    const e = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }).catch((x) => x);
    expect(e.code).toBe("INSUFFICIENT_FUNDS");
    expect(e.message).toMatch(/still pending/);
    expect(net.sent.length).toBe(before);
    expect((await w.getLeafStatus(a.id)).used).toBe(next);
    // The pending send lands: its leaf is used on chain, so it no longer counts twice.
    net.markUsed(a.address, 0n, first.leaf);
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("included");
  });

  it("R4-08: keeps counting a pending send after 31 minutes (no timer), and stops once its leaf is used on chain", async () => {
    const { net, w, a } = await setup();
    const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    (net as any).accountFunds = async () => ({ balance: ((q.maxCostWei + 1n) * 3n) / 2n, deposit: 0n });
    net.dropNext = 1;
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("pending");
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("INSUFFICIENT_FUNDS");
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 31 * 60_000;
      expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("INSUFFICIENT_FUNDS");
      Date.now = () => realNow() + 30 * 24 * 3600_000;
      expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("INSUFFICIENT_FUNDS");
    } finally { Date.now = realNow; }
    const [p] = await w.pendingSends(a.id);
    net.markUsed(a.address, 0n, p.leaf);
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("included");
    expect(await w.pendingSends(a.id)).toEqual([]);
  });
});

describe("A-01: the margin clamp shrinks the verification margin first", () => {
  const bound = (op: any) => bundlerTxGasBound(op, BUNDLER_EXECUTOR_GAS_MULTIPLIER);
  async function fresh(est: { callGasLimit: bigint; verificationGasLimit: bigint; preVerificationGas: bigint }) {
    const net = new FakeNet();
    net.estimate = async () => ({ ...est });
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    return { net, w, a };
  }

  it("keeps the full callGasLimit and preVerificationGas margins when shrinking verificationGasLimit is enough", async () => {
    const est = { callGasLimit: 23_647n, verificationGasLimit: 6_000_000n, preVerificationGas: 92_686n };
    const { net, w, a } = await fresh(est);
    const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(q.verificationGasLimit < (est.verificationGasLimit * 12n) / 10n).toBe(true);
    expect(q.verificationGasLimit >= est.verificationGasLimit).toBe(true);
    expect(q.callGasLimit).toBe((est.callGasLimit * 12n) / 10n + 10_000n);
    expect(q.preVerificationGas).toBe((est.preVerificationGas * 11n) / 10n);
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("included");
    expect(bound(net.sent.at(-1)!) <= MAX_GAS_PER_OP).toBe(true);
  });

  it("shrinks the call and preVerification margins only when verificationGasLimit at its estimate still does not fit", async () => {
    // The review's worst case: even with verificationGasLimit at the estimate, the full call/PVG margins do not fit.
    const est = { callGasLimit: 366_579n, verificationGasLimit: 6_198_210n, preVerificationGas: 92_686n };
    const { net, w, a } = await fresh(est);
    const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(q.verificationGasLimit).toBe(est.verificationGasLimit);
    expect(q.callGasLimit >= est.callGasLimit).toBe(true);
    expect(q.callGasLimit < (est.callGasLimit * 12n) / 10n + 10_000n).toBe(true);
    expect(q.preVerificationGas >= est.preVerificationGas).toBe(true);
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("included");
    expect(bound(net.sent.at(-1)!) <= MAX_GAS_PER_OP).toBe(true);
  });
});

describe("A-05: the committed bundler config matches the core's per-UserOp limit", () => {
  it("bundler/alto.config.json sets max-gas-per-user-op to MAX_GAS_PER_OP (7M)", async () => {
    const { readFileSync } = await import("node:fs");
    const cfg = JSON.parse(readFileSync(new URL("../../../bundler/alto.config.json", import.meta.url), "utf8"));
    expect(BigInt(cfg["max-gas-per-user-op"])).toBe(MAX_GAS_PER_OP);
    expect(MAX_GAS_PER_OP).toBe(7_000_000n);
  });
});

describe("A-06: the bundler fee floor is re-checked right before the leaf is reserved", () => {
  it("refuses with FEE_CHANGED, without signing, when maxFeePerGas or the priority fee rose after the quote", async () => {
    for (const bump of [{ maxFeePerGas: 1_100_000_000n, maxPriorityFeePerGas: 1_000_000_000n }, { maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000_001n }]) {
      const { net, w, a } = await setup();
      let calls = 0;
      net.gasPrice = async () => (++calls === 1 ? { maxFeePerGas: net.maxFee, maxPriorityFeePerGas: net.maxFee } : bump);
      const before = net.sent.length, next = (await w.getLeafStatus(a.id)).used;
      expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("FEE_CHANGED");
      expect(calls).toBe(2);
      expect(net.sent.length).toBe(before);
      expect((await w.getLeafStatus(a.id)).used).toBe(next);
    }
  });

  it("also guards cancels, and sends normally when the price is unchanged or lower", async () => {
    const { net, w, a, acct } = await setup();
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    let calls = 0;
    net.gasPrice = async () => (++calls === 1 ? { maxFeePerGas: net.maxFee, maxPriorityFeePerGas: net.maxFee } : { maxFeePerGas: net.maxFee * 2n, maxPriorityFeePerGas: net.maxFee });
    const next = (await w.getLeafStatus(a.id)).used;
    expect(await code(w.cancelRotation(a.id))).toBe("FEE_CHANGED");
    expect((await w.getLeafStatus(a.id)).used).toBe(next);
    net.gasPrice = async () => ({ maxFeePerGas: net.maxFee, maxPriorityFeePerGas: net.maxFee });
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included" });
  });
});

describe("D-04: large calldata and the EIP-7623 floor", () => {
  const op = (dataBytes: number, fill = "ab"): UserOperationV07 => ({
    sender: "0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a", nonce: nonceForLeaf(0n, 1),
    callData: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: [RECIPIENT, 0n, ("0x" + fill.repeat(dataBytes)) as Hex] }),
    callGasLimit: 50_000n + BigInt(dataBytes) * 20n, verificationGasLimit: 320_000n, preVerificationGas: 60_000n,
    maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, signature: "0x" + "5a".repeat(2508) as Hex,
  });

  it("leaves ordinary and 16 KB sends unchanged and refuses large-calldata ops whose EIP-7623 floor exceeds Alto's bundle gas limit", () => {
    const flat = (n: number) => ({ ...op(n), callGasLimit: 50_000n });
    expect(bundlerTxGasBound(op(0), BUNDLER_EXECUTOR_GAS_MULTIPLIER) < MAX_GAS_PER_OP).toBe(true);
    expect(bundlerTxGasBound(op(16_000), BUNDLER_EXECUTOR_GAS_MULTIPLIER) < MAX_GAS_PER_OP).toBe(true);
    expect(bundlerTxGasBound(flat(80_000), BUNDLER_EXECUTOR_GAS_MULTIPLIER) > MAX_GAS_PER_OP).toBe(true);
    // A large callGasLimit (a callee that copies or hashes the data) lifts Alto's limit above the floor: allowed.
    expect(bundlerTxGasBound(op(40_000), BUNDLER_EXECUTOR_GAS_MULTIPLIER) < MAX_GAS_PER_OP).toBe(true);
  });

  it("R4-05: sends an 80 KB non-zero payload with verificationGasLimit raised to cover the floor, and refuses one whose floor exceeds 7M with GAS_LIMIT before signing", async () => {
    const { net, w, a } = await setup();
    net.estimate = (async (o: UserOperationV07) => ({ callGasLimit: 50_000n, verificationGasLimit: 320_000n, preVerificationGas: 60_000n + BigInt((o.callData.length - 2) / 2) * 16n })) as typeof net.estimate;
    const ok = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 0n, data: ("0x" + "ab".repeat(80_000)) as Hex });
    expect(ok.status).toBe("included");
    expect(net.sent.at(-1)!.verificationGasLimit > 320_000n).toBe(true);
    const before = net.sent.length, next = (await w.getLeafStatus(a.id)).used;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 0n, data: ("0x" + "ab".repeat(200_000)) as Hex }))).toBe("GAS_LIMIT");
    expect(net.sent.length).toBe(before);
    expect((await w.getLeafStatus(a.id)).used).toBe(next);
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 0n, data: ("0x" + "ab".repeat(4_000)) as Hex })).status).toBe("included");
  });
});

describe("D-05: a submit failure after signing says the op may still land", () => {
  it("RpcBundlerClient: a send timeout or rate limit says the signed op may still land; other calls still say nothing was signed", async () => {
    const { RpcBundlerClient } = await import("../src/chain.ts");
    const op: UserOperationV07 = { sender: RECIPIENT, nonce: 0n, callData: "0x", callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, signature: "0x" };
    const hang = new RpcBundlerClient("http://bundler.invalid", (() => new Promise(() => {})) as any, undefined, { requestTimeoutMs: 20, deadlineMs: 30 });
    const e1 = await hang.send(op).catch((e) => e);
    expect(e1.message).toMatch(/already signed and may still land/);
    expect(e1.message).not.toMatch(/nothing was signed/);
    const e2 = await hang.receipt(("0x" + "11".repeat(32)) as Hex).catch((e) => e);
    expect(e2.message).toMatch(/nothing was signed/);
    const limited = new RpcBundlerClient("http://bundler.invalid", (async () => ({ ok: false, status: 429, json: async () => ({}) })) as any, undefined, { deadlineMs: 30, baseDelayMs: 5 });
    const e3 = await limited.send(op).catch((e) => e);
    expect(e3.message).toMatch(/rate limiting/);
    expect(e3.message).toMatch(/may still land/);
    const e4 = await limited.gasPrice().catch((e) => e);
    expect(e4.message).toMatch(/nothing was signed/);
  });

  it("a send timeout returns pending with a may-still-land warning, keeps the leaf used, and returns the receipt if it shows up", async () => {
    const { CoreError } = await import("../src/errors.ts");
    const { net, w, a } = await setup();
    const realSend = net.send.bind(net);
    net.send = async (op) => { await realSend(op); throw new CoreError("BUNDLER", "eth_sendUserOperation: the RPC endpoint did not answer before the timeout; the UserOp was already signed and may still land; check its status before retrying"); };
    const next = (await w.getLeafStatus(a.id)).used;
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(r.status).toBe("included");
    expect((await w.getLeafStatus(a.id)).used).toBe(next + 1);

    const { net: n2, w: w2, a: a2 } = await setup();
    n2.send = async () => { throw new TypeError("fetch failed"); };
    const before = (await w2.getLeafStatus(a2.id)).used;
    const p = await w2.buildAndSend({ accountId: a2.id, to: RECIPIENT, valueWei: 1n });
    expect(p.status).toBe("pending");
    expect(p.warning).toMatch(/may still land/);
    expect((await w2.getLeafStatus(a2.id)).used).toBe(before + 1);
  });

  it("an explicit bundler rejection is rethrown, and the leaf it signed stays used", async () => {
    const { BundlerRejection } = await import("../src/errors.ts");
    const { net, w, a } = await setup();
    net.send = async () => { throw new BundlerRejection("eth_sendUserOperation: AA21 didn't pay prefund", -32500); };
    (net as any).simulateHandleOps = async () => ({ ok: false, reason: "AA21 didn't pay prefund" });
    const before = (await w.getLeafStatus(a.id)).used;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("BUNDLER");
    expect((await w.getLeafStatus(a.id)).used).toBe(before + 1);
    expect(await w.pendingSends(a.id)).toEqual([]);
  });
});

describe("executeRotation: a finalize without a receipt is finalize-pending, not finalized", () => {
  it("returns finalize-pending while the receipt is missing, and finalized once the finalize is included and confirmed", async () => {
    const { net, w, a } = await setup();
    await w.exportBackup(PASS2);
    expect((await w.executeRotation(a.id)).phase).toBe("proposed");
    net.now += 172800;
    const realReceipt = net.receipt.bind(net);
    net.receipt = async () => null;
    const r = await w.executeRotation(a.id);
    expect(r.phase).toBe("finalize-pending");
    expect(r.send!.status).toBe("pending");
    expect(r.message).toMatch(/not confirmed active/);
    net.receipt = realReceipt;
    expect(w.listAccounts()[0].epoch).toBe(0);
  });
});
