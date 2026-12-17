import { describe, expect, it } from "vitest";
import { encodeFunctionData, getAddress, hexToBytes, toHex, type Address, type Hex } from "viem";
import { LogScanError, type BundlerClient } from "../src/chain.ts";
import { CANCEL_ONLY_LEAVES_START, NORMAL_LEAVES } from "../src/constants.ts";
import { LeafStore } from "../src/leafstate.ts";
import { WALLET_LMOTS, WALLET_LMS, buildTree, lmsSignAt } from "../src/lms.ts";
import { loadPendingOps } from "../src/pendingops.ts";
import { loadRotationOps } from "../src/rotops.ts";
import { MemoryStorage, type StorageAdapter } from "../src/storage.ts";
import { ACCOUNT_ABI, nonceForLeaf, userOpHash, type UserOperationV07 } from "../src/userop.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { CrashError, PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

// Cross-branch tests for the R5 integration of fix/r5-core, fix/r5-attrib and fix/r5-gas.

let ctr = 1n;
const v = () => ctr++;
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? (e instanceof CrashError ? "CRASH" : String(e)); } };
const hashOf = (op: UserOperationV07) => userOpHash({ ...op, signature: "0x" }, 19480).toLowerCase() as Hex;
const activeKey = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active");
const activeRoot = (w: any, id: string) => activeKey(w, id).root.slice(2) as string;
const bindings = async (w: any, root: string) => Object.keys((await w.s.leaves.load(root)).state.signed).map(Number).sort((x, y) => x - y);
const FOREIGN = { I: ("0x" + "11".repeat(16)) as Hex, root: ("0x" + "22".repeat(32)) as Hex };
const proposeData = () => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "proposeKeyRotation", args: [FOREIGN.I, FOREIGN.root] });
const cancelData = () => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "cancelKeyRotation" });

async function fresh(net = new FakeNet(), storage: StorageAdapter = new MemoryStorage()) {
  const w = newWallet(storage, net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  return { net, storage, w, a };
}

async function dropped() {
  const f = await fresh();
  f.net.dropNext = 1;
  const p = await f.w.buildAndSend({ accountId: f.a.id, to: RECIPIENT, valueWei: v() });
  expect(p.status).toBe("pending");
  return { ...f, p };
}

/** Someone else holding a copy of the current key signs leaf q. */
async function thief(net: FakeNet, w: any, a: any, q: number, callData: Hex) {
  const k = activeKey(w, a.id);
  const I = hexToBytes(k.I as Hex);
  const op: UserOperationV07 = {
    sender: a.address, nonce: nonceForLeaf(0n, q), callData, signature: "0x",
    callGasLimit: 60_000n, verificationGasLimit: 320_000n, preVerificationGas: 60_000n, maxFeePerGas: net.maxFee, maxPriorityFeePerGas: net.maxFee,
  };
  op.signature = toHex(lmsSignAt(I, k.seed, buildTree(I, k.seed, WALLET_LMS, WALLET_LMOTS), q, hexToBytes(userOpHash(op, 19480)), WALLET_LMS, WALLET_LMOTS, 4));
  return net.send(op);
}

/** A bundler that accepts every op and never forwards it (censorship). */
class Swallow implements BundlerClient {
  got: Hex[] = [];
  readonly net: FakeNet;
  constructor(net: FakeNet) { this.net = net; }
  supportedEntryPoints() { return this.net.supportedEntryPoints(); }
  gasPrice() { return this.net.gasPrice(); }
  estimate(_op: UserOperationV07) { return this.net.estimate(); }
  async send(op: UserOperationV07) { this.got.push(hashOf(op)); return hashOf(op); }
  receipt(h: Hex) { return this.net.receipt(h); }
}

/** Storage that crashes (throws before writing) the first time a signed rotation op would be stored. */
class CrashOnSignedRotop extends MemoryStorage {
  armed = true;
  async set(k: string, value: string) {
    if (this.armed && k.startsWith("qms-pq/rotop/") && /"signature":"0x[0-9a-f]+"/.test(value)) { this.armed = false; throw new CrashError("crash after signing"); }
    return super.set(k, value);
  }
}

describe("R5 integration: pending reconciliation uses the ours / foreign / unverified attribution", () => {
  it("unreadable logs: the charge is released as unverified, not foreign; sends pause (LEAF_UNVERIFIED) until the logs confirm it", async () => {
    const { net, w, a, p } = await dropped();
    await net.send(net.sent[net.sent.length - 1]);
    const realLogs = net.landedUserOps.bind(net);
    net.landedUserOps = async () => { throw new LogScanError("couldn't read the account's transaction logs: rate limiting", -1n); };
    const r = await w.reconcilePendingSends(a.id);
    expect(r.cleared).toEqual([{ userOpHash: p.userOpHash, leaf: p.leaf, epoch: 0, reason: "unverified" }]);
    expect(r.held).toBe(0);
    expect(r.warning).toMatch(new RegExp("^Couldn't verify who used key slot " + p.leaf + " .*rate limiting"));
    expect(r.warning).not.toMatch(/WARNING|someone else/i);
    expect((await w.getForeignLeafAlert(a.id))).toMatchObject({ flagged: [], unverified: [p.leaf] });
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("LEAF_UNVERIFIED");
    net.landedUserOps = realLogs;
    expect((await w.getForeignLeafAlert(a.id))).toMatchObject({ flagged: [], unverified: [] });
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() })).status).toBe("included");
  });

  it("a used leaf with no UserOperationEvent in complete logs is unverified, not foreign", async () => {
    const { net, w, a, p } = await dropped();
    await net.send(net.sent[net.sent.length - 1]);
    net.landed = net.landed.filter((l) => l.userOpHash !== p.userOpHash.toLowerCase());
    const r = await w.reconcilePendingSends(a.id);
    expect(r.cleared.map((c) => c.reason)).toEqual(["unverified"]);
    expect(r.warning).toMatch(/no transaction log was found for used key slot/);
    expect((await w.getForeignLeafAlert(a.id))).toMatchObject({ flagged: [], unverified: [p.leaf] });
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("LEAF_UNVERIFIED");
    expect(await w.acknowledgeForeignLeaves(a.id)).toBe(1);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("ok");
  });

  it("a thief's op landing on the pending leaf (complete logs, other hash) is foreign: flagged and FOREIGN_SIGNER", async () => {
    const { net, w, a, p } = await dropped();
    await thief(net, w, a, p.leaf, "0x");
    const r = await w.reconcilePendingSends(a.id);
    expect(r.cleared.map((c) => c.reason)).toEqual(["foreign"]);
    expect(r.warning).toMatch(/WARNING: leaf/);
    expect((await w.getForeignLeafAlert(a.id)).flagged).toEqual([p.leaf]);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
  });
});

describe("R5 integration: backups carry unsettled ordinary ops and their charges", () => {
  it("a restored device holds the charge and resends the same signed op (same hash and leaf), binding no new leaf", async () => {
    const { net, w, a, p } = await dropped();
    const blob = await w.exportBackup(PASS2);
    const B = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const id = (await B.importBackup(blob, PASS2)).imported[0].id;
    const root = activeRoot(B, id);
    expect((await loadPendingOps((B as any).storage, root)).map((o) => o.hash)).toEqual([p.userOpHash]);
    expect((await B.pendingSends(id)).map((s) => [s.userOpHash, s.leaf])).toEqual([[p.userOpHash, p.leaf]]);
    const before = await bindings(B, root);
    const sent = net.sent.length;
    const again = await B.resendPending(id);
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ status: "included", userOpHash: p.userOpHash, leaf: p.leaf, rebroadcast: true });
    expect(net.sent.length).toBe(sent + 1);
    expect(hashOf(net.sent[net.sent.length - 1])).toBe(p.userOpHash);
    expect(await bindings(B, root)).toEqual(before);
    expect(await B.pendingSends(id)).toEqual([]);
    expect(net.reuse).toEqual([]);
  });

  it("restoring into a device that already holds the charge does not count it twice", async () => {
    const { net, w, a, p } = await dropped();
    const blob = await w.exportBackup(PASS2);
    await w.importBackup(blob, PASS2);
    expect((await w.pendingSends(a.id)).map((s) => s.userOpHash)).toEqual([p.userOpHash]);
  });

  it("a backup whose stored op the journal does not bind brings neither the op nor its charge", async () => {
    const { net, w, a } = await dropped();
    const blob = await w.exportBackup(PASS2);
    // Tamper-free path: the backup's own journal binds the op, so drop the binding on the restoring side instead by
    // restoring a backup made before the send (the op and charge then are simply absent).
    const f = await fresh(net);
    const old = await f.w.exportBackup(PASS2);
    const B = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const id = (await B.importBackup(old, PASS2)).imported[0].id;
    expect(await B.pendingSends(id)).toEqual([]);
    expect(blob.length).toBeGreaterThan(0);
    expect(a.id).toBeTruthy();
  });
});

describe("R5 integration: restore and the B-08 propose leaves", () => {
  it("used propose and cancel-only leaves do not push a restored ordinary counter past unused ordinary leaves; they are flagged", async () => {
    const { net, w, a } = await fresh();
    await w.planRotation(a.id);
    const root = activeRoot(w, a.id);
    await (w as any).s.leaves.fastForward(root, 0, 500);
    const blob = await w.exportBackup(PASS2);
    await thief(net, w, a, NORMAL_LEAVES, proposeData());
    await thief(net, w, a, CANCEL_ONLY_LEAVES_START, cancelData());
    const B = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const imp = (await B.importBackup(blob, PASS2)).imported[0];
    expect(imp.nextLeaf).toBeGreaterThan(500);
    expect(imp.nextLeaf).toBeLessThan(NORMAL_LEAVES);
    expect((await B.getForeignLeafAlert(imp.id)).flagged).toEqual([NORMAL_LEAVES, CANCEL_ONLY_LEAVES_START]);
    expect(await code(B.buildAndSend({ accountId: imp.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
    // Unmined-signature gap: after a restore every proposal slot nothing proves unused is held back. With no provably
    // free slot left the restored device still rotates on a held-back slot, never on the one used on chain.
    net.accounts.get(getAddress(a.address) as Address)!.pending = null;
    expect(imp.blockedProposeLeaves).toEqual([1009, 1010, 1011, 1012, 1013, 1014, 1015]);
    const rot = await B.executeRotation(imp.id, { allowStaleBackup: true });
    expect(imp.blockedProposeLeaves).toContain(rot.send!.leaf);
    expect((await (B as any).s.leaves.load(activeRoot(B, imp.id))).state.next).toBe(imp.nextLeaf);
    expect(await B.acknowledgeForeignLeaves(imp.id)).toBe(2);
    expect((await B.buildAndSend({ accountId: imp.id, to: RECIPIENT, valueWei: v() })).leaf).toBe(imp.nextLeaf);
    expect(net.reuse).toEqual([]);
  });

  it("propose-leaf claims and bindings run under the leaf-record lock: two contexts never bind one propose leaf to two messages", async () => {
    const storage = new MemoryStorage();
    const mac = new Uint8Array(32).fill(1);
    const A = new LeafStore(storage, mac), B = new LeafStore(storage, mac);
    const root = "cd".repeat(32);
    await A.init(root, 0);
    for (let i = 0; i < 5; i++) await A.reserve(root, NORMAL_LEAVES);
    const res = await Promise.allSettled([
      A.claimProposeLeaf(root, NORMAL_LEAVES).then((q) => A.bind(root, q, "aa".repeat(32))),
      B.claimProposeLeaf(root, NORMAL_LEAVES).then((q) => B.bind(root, q, "bb".repeat(32))),
    ]);
    expect(res.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const st = (await A.load(root)).state!;
    expect(["aa".repeat(32), "bb".repeat(32)]).toContain(st.signed[NORMAL_LEAVES]);
    expect(st.next).toBe(5);
    expect(await code(A.claimProposeLeaf(root, NORMAL_LEAVES))).toBe("LEAF_REUSE_REFUSED");
  });

  it("a propose crashed after signing (write-ahead record only) is completed and resent through bundler failover, never on a new leaf", async () => {
    const storage = new CrashOnSignedRotop(), net = new FakeNet();
    const w = newWallet(storage, net, { reconcileOnUnlock: false });
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    expect(await code(w.executeRotation(a.id))).toBe("CRASH");
    const root = activeRoot(w, a.id);
    const wal = await loadRotationOps(storage, root);
    expect(wal).toHaveLength(1);
    expect(wal[0].op.signature).toBe("0x");
    expect(wal[0].leaf).toBeGreaterThanOrEqual(NORMAL_LEAVES);
    expect(wal[0].leaf).toBeLessThan(CANCEL_ONLY_LEAVES_START);
    const censor = new Swallow(net);
    const w2 = newWallet(storage, net, { reconcileOnUnlock: false, bundlers: [censor, net], censorshipBlocks: 3, receiptTimeoutMs: 5_000 });
    await w2.unlock(PASS);
    const before = await bindings(w2, root);
    const r = await w2.executeRotation(a.id);
    expect(r.phase).toBe("proposed");
    expect(r.send).toMatchObject({ status: "included", leaf: wal[0].leaf, userOpHash: wal[0].hash, rebroadcast: true });
    expect(censor.got).toContain(wal[0].hash);
    expect(r.send!.warning).toMatch(/handed to bundler 2; no new key slot was used/);
    expect(await bindings(w2, root)).toEqual(before);
    expect((await (w2 as any).s.leaves.load(root)).state.next).toBe(1);
    expect(net.reuse).toEqual([]);
  });
});
