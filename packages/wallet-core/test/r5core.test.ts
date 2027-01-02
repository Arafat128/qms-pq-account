import { describe, expect, it } from "vitest";
import { type Hex } from "viem";
import { hexToBytes } from "../src/bytes.ts";
import { NORMAL_LEAVES } from "../src/constants.ts";
import { sealNew, serializeEnvelope } from "../src/envelope.ts";
import { LeafStore } from "../src/leafstate.ts";
import { WALLET_LMOTS, WALLET_LMS, buildTree, lmsSignAt } from "../src/lms.ts";
import { loadRotationOps, mergeRotationOps, rotationOpsKey, type StoredRotationOp } from "../src/rotops.ts";
import { MemoryStorage, STORAGE_KEYS, type StorageAdapter } from "../src/storage.ts";
import { encodeVault, decodeVault } from "../src/vaultdata.ts";
import { pendingLedgerName } from "../src/wallet.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { CrashError, PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

let ctr = 1n;
const v = () => ctr++;
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? (e instanceof CrashError ? "CRASH" : String(e)); } };
const activeRoot = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active").root.slice(2);
const pendingRoot = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "pending").root.slice(2);
const FOREIGN_KEY = { I: ("0x" + "77".repeat(16)) as Hex, root: ("0x" + "66".repeat(32)) as Hex };

async function fresh(net = new FakeNet(), storage: StorageAdapter = new MemoryStorage()) {
  const w = newWallet(storage, net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  return { net, storage, w, a };
}

/** Storage that crashes (throws before writing) the first time a signed rotation op would be stored. */
class CrashOnSignedRotop extends MemoryStorage {
  armed = true;
  async set(k: string, value: string) {
    if (this.armed && k.startsWith("qms-pq/rotop/") && /"signature":"0x[0-9a-f]+"/.test(value)) { this.armed = false; throw new CrashError("crash after signing"); }
    return super.set(k, value);
  }
}

describe("R5-1: one install can never sign a leaf twice", () => {
  it("LMS signing is deterministic in (seed, leaf, message): re-signing a bound leaf yields the identical signature", () => {
    const I = new Uint8Array(16).fill(3), seed = new Uint8Array(32).fill(9), msg = new Uint8Array(32).fill(5);
    const t = buildTree(I, seed, WALLET_LMS, WALLET_LMOTS);
    const s1 = lmsSignAt(I, seed, t, 7, msg, WALLET_LMS, WALLET_LMOTS, 256);
    const s2 = lmsSignAt(I, seed, t, 7, msg, WALLET_LMS, WALLET_LMOTS, 256);
    expect(Buffer.from(s1).equals(Buffer.from(s2))).toBe(true);
  }, 60_000);

  it("concurrent fastForward (restore/resync) never drops a binding another context just wrote", async () => {
    const storage = new MemoryStorage();
    const mac = new Uint8Array(32).fill(1);
    const A = new LeafStore(storage, mac), B = new LeafStore(storage, mac);
    const root = "ab".repeat(32);
    await A.init(root, 0);
    const qs: number[] = [];
    for (let i = 0; i < 12; i++) qs.push(await A.reserve(root, NORMAL_LEAVES));
    const h = (q: number) => q.toString(16).padStart(2, "0").repeat(32);
    await Promise.all([
      ...qs.map((q) => A.bind(root, q, h(q))),
      ...qs.map((q) => B.fastForward(root, 0, q + 2, { [String(100 + q)]: h(100 + q) })),
    ]);
    const l = await B.load(root);
    expect(l.status).toBe("ok");
    for (const q of qs) expect(l.state!.signed[q]).toBe(h(q));
    for (const q of qs) expect(l.state!.signed[100 + q]).toBe(h(100 + q));
  });

  it("crash after signing a cancel, before the signed op is stored: the retry resends the identical signature on the same leaf", async () => {
    const storage = new CrashOnSignedRotop(), net = new FakeNet();
    const w = newWallet(storage, net, { reconcileOnUnlock: false });
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    net.accounts.get(a.address)!.pending = { ...FOREIGN_KEY, executeAfter: net.now + 3600 };
    expect(await code(w.cancelRotation(a.id))).toBe("CRASH");
    const root = activeRoot(w, a.id);
    const wal = await loadRotationOps(storage, root);
    expect(wal).toHaveLength(1);
    expect(wal[0].op.signature).toBe("0x");
    const sentBefore = net.sent.length;
    // Restart: a new instance on the same storage.
    const w2 = newWallet(storage, net, { reconcileOnUnlock: false });
    await w2.unlock(PASS);
    const r = await w2.cancelRotation(a.id);
    expect(r).toMatchObject({ status: "included", leaf: wal[0].leaf, userOpHash: wal[0].hash, rebroadcast: true });
    expect(net.sent.length).toBe(sentBefore + 1);
    expect(net.accounts.get(a.address)!.pending).toBeNull();
    expect((await (w2 as any).s.leaves.load(root)).state.next).toBe(wal[0].leaf + 1);
    expect(net.reuse).toEqual([]);
  });

  it("every vault gets its own install id; a backup never carries it and each restore gets a fresh one", async () => {
    const { net, w } = await fresh();
    const id1 = (w as any).s.data.installId;
    expect(id1).toMatch(/^[0-9a-f]{32}$/);
    const blob = await w.exportBackup(PASS2);
    const B = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    await B.importBackup(blob, PASS2);
    const id2 = (B as any).s.data.installId;
    expect(id2).toMatch(/^[0-9a-f]{32}$/);
    expect(id2).not.toBe(id1);
    expect(() => decodeVault(encodeVault({ v: 1, accounts: [], keysChangedAt: null, lastBackupAt: null, installId: id1 }), { allowLeaves: true })).toThrow(/install id/);
  });
});

describe("R5-1: two installs holding one key are detected and stopped before they can collide", () => {
  it("devices restored from one backup: the second signer is paused (FOREIGN_SIGNER) until the owner acknowledges; no leaf is ever reused", async () => {
    const { net, w: A, a } = await fresh();
    const blob = await A.exportBackup(PASS2);
    const B = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false, restoreSkipSpan: 0 });
    const ib = (await B.importBackup(blob, PASS2)).imported[0];
    const rb = await B.buildAndSend({ accountId: ib.id, to: RECIPIENT, valueWei: v() });
    expect(rb.status).toBe("included");
    // A restarts: its first use of the key in the session rescans the chain and finds B's leaf.
    const A2 = newWallet((A as any).storage, net, { reconcileOnUnlock: false });
    await A2.unlock(PASS);
    expect(await code(A2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
    expect((await A2.getForeignLeafAlert(a.id)).flagged).toEqual([rb.leaf]);
    expect(await A2.acknowledgeForeignLeaves(a.id, [999])).toBe(0);
    expect(await A2.acknowledgeForeignLeaves(a.id)).toBe(1);
    const ra = await A2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(ra.status).toBe("included");
    // B now sees A's new leaf in its guard window or its next scan and pauses too.
    const B2 = newWallet((B as any).storage, net, { reconcileOnUnlock: false });
    await B2.unlock(PASS2);
    expect(await code(B2.buildAndSend({ accountId: ib.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
    expect(net.reuse).toEqual([]);
  });

  it("a foreign leaf inside the guard window pauses ordinary sends at once (same session), but cancels still go through", async () => {
    const { net, w, a } = await fresh();
    net.markUsed(a.address, 0n, 2);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("ROLLBACK_DETECTED");
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
    net.accounts.get(a.address)!.pending = { ...FOREIGN_KEY, executeAfter: net.now + 3600 };
    expect((await w.cancelRotation(a.id)).status).toBe("included");
    expect(net.reuse).toEqual([]);
  });

  it("a tampered foreign record loses its acknowledgements, never its flags", async () => {
    const { storage, net, w, a } = await fresh();
    net.markUsed(a.address, 0n, 2);
    await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }));
    await w.acknowledgeForeignLeaves(a.id);
    const key = STORAGE_KEYS.app("_foreign:" + a.address.slice(2).toLowerCase() + ":0");
    const raw = (await storage.get(key))!;
    const cur = raw.match(/"ct":"(.)/)?.[1] ?? "";
    const flip = cur === "A" ? "B" : "A";
    await storage.set(key, raw.replace(/"ct":"./, '"ct":"' + flip));
    const w2 = newWallet(storage, net, { reconcileOnUnlock: false });
    await w2.unlock(PASS);
    expect(await code(w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
  });
});

describe("R5-2: backups carry stored rotation ops and the signed-leaf journal (format 2)", () => {
  async function proposedButDropped() {
    const { net, storage, w, a } = await fresh();
    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    net.dropNext = 1;
    const p = await w.executeRotation(a.id);
    expect(p.phase).toBe("propose-pending");
    return { net, storage, w, a, leaf: p.send!.leaf, hash: p.send!.userOpHash };
  }

  it("a restored device resends the stored propose (same hash, same leaf) instead of signing a new one", async () => {
    const { net, w, a, leaf, hash } = await proposedButDropped();
    const blob = await w.exportBackup(PASS2);
    const B = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const ib = (await B.importBackup(blob, PASS2)).imported[0];
    const ops = await loadRotationOps((B as any).storage, activeRoot(B, ib.id));
    expect(ops.map((o) => [o.leaf, o.hash])).toEqual([[leaf, hash]]);
    const r = await B.executeRotation(ib.id);
    expect(r.send).toMatchObject({ leaf, userOpHash: hash, rebroadcast: true, status: "included" });
    expect(net.reuse).toEqual([]);
  });

  it("restoring an old (format 1) backup still works: no rotops section, counters and journal restored", async () => {
    const { net, w, a } = await fresh();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    const s = (w as any).s;
    const root = activeRoot(w, a.id);
    const l = await s.leaves.load(root);
    const data = { v: 1 as const, keysChangedAt: s.data.keysChangedAt, lastBackupAt: new Date().toISOString(), leaves: { ["0x" + root]: { next: l.state.next, signed: { ...l.state.signed } } }, accounts: s.data.accounts.map((x: any) => ({ ...x, keys: x.keys.map((k: any) => ({ ...k })) })) };
    const { envelope } = await sealNew("qms-pq-backup", PASS2, encodeVault(data), { app: "qms-pq-wallet", chainId: 19480, writeCounter: 1, updatedAt: data.lastBackupAt }, (w as any).kdf);
    const old = serializeEnvelope(envelope);
    const B = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const ib = (await B.importBackup(old, PASS2)).imported[0];
    expect(ib.backupNext).toBe(2);
    const bl = await (B as any).s.leaves.load(activeRoot(B, ib.id));
    expect(bl.state.signed).toMatchObject(l.state.signed);
    expect((await B.buildAndSend({ accountId: ib.id, to: RECIPIENT, valueWei: v() })).status).toBe("included");
    expect(net.reuse).toEqual([]);
  });

  it("refuses a backup from a newer format instead of restoring it with parts missing", async () => {
    const { w } = await fresh();
    const s = (w as any).s;
    const data = { v: 1 as const, bv: 3, keysChangedAt: null, lastBackupAt: null, leaves: {}, accounts: s.data.accounts };
    const { envelope } = await sealNew("qms-pq-backup", PASS2, encodeVault(data), { app: "qms-pq-wallet", chainId: 19480, writeCounter: 1, updatedAt: new Date().toISOString() }, (w as any).kdf);
    const B = newWallet(new MemoryStorage(), new FakeNet(), { reconcileOnUnlock: false });
    const e = await B.importBackup(serializeEnvelope(envelope), PASS2).catch((x) => x);
    expect(e.code).toBe("BAD_BACKUP");
    expect(e.message).toMatch(/newer wallet version/);
  });

  it("merging an older backup into a newer device never lowers the counter or drops a local binding or stored op", async () => {
    const { net, storage, w, a, leaf, hash } = await proposedButDropped();
    const older = await w.exportBackup(PASS2);
    const root = activeRoot(w, a.id);
    // After the backup this device moved on: a higher counter and a new binding the backup does not know.
    await (w as any).s.leaves.fastForward(root, 0, leaf + 4, { [String(leaf + 2)]: "cd".repeat(32) });
    const before = (await (w as any).s.leaves.load(root)).state;
    await w.importBackup(older, PASS2);
    const after = (await (w as any).s.leaves.load(root)).state;
    expect(after.next).toBeGreaterThanOrEqual(before.next);
    for (const [q, m] of Object.entries(before.signed)) expect(after.signed[q]).toBe(m);
    const ops = await loadRotationOps(storage, root);
    expect(ops.map((o) => [o.leaf, o.hash])).toEqual([[leaf, hash]]);
    expect(net.reuse).toEqual([]);
  });

  it("mergeRotationOps: one entry per leaf, a signed entry beats a write-ahead one, entries the journal does not bind are dropped", () => {
    const op = (leaf: number, hash: string, sig: Hex): StoredRotationOp => ({ mode: "cancel", leaf, epoch: 0, hash: ("0x" + hash) as Hex, at: 1,
      op: { sender: RECIPIENT, nonce: 0n, callData: "0x", callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, signature: sig } });
    const h1 = "11".repeat(32), h2 = "22".repeat(32);
    const m = mergeRotationOps([op(5, h1, "0x")], [op(5, h1, "0xabcd"), op(6, h2, "0xab"), op(7, h1, "0xab")], { 5: h1, 6: h2, 7: h2 });
    expect(m.map((o) => [o.leaf, o.op.signature])).toEqual([[5, "0xabcd"], [6, "0xab"]]);
  });

  it("the encoded backup holds the rotops section under its key root", async () => {
    const { w, a, leaf } = await proposedButDropped();
    const blob = await w.exportBackup(PASS2);
    const { openWithPass } = await import("../src/envelope.ts");
    const { plaintext } = await openWithPass(blob, "qms-pq-backup", PASS2);
    const d = decodeVault(plaintext, { allowLeaves: true });
    expect(d.bv).toBe(2);
    expect(d.installId).toBeUndefined();
    expect((d.rotops!["0x" + activeRoot(w, a.id)] as any[]).map((o) => o.leaf)).toEqual([leaf]);
    expect(rotationOpsKey(activeRoot(w, a.id))).toContain("qms-pq/rotop/");
  });
});

describe("R5-3: pending charges are cleared only when the chain proves they can never land", () => {
  async function dropped() {
    const f = await fresh();
    f.net.dropNext = 1;
    const p = await f.w.buildAndSend({ accountId: f.a.id, to: RECIPIENT, valueWei: v() });
    expect(p.status).toBe("pending");
    return { ...f, p };
  }

  it("a never-landed send stays held however much time passes (no timeout), and a bundler receipt alone does not clear it", async () => {
    const { net, w, a, p } = await dropped();
    net.now += 365 * 86400;
    net.receipts.set(p.userOpHash.toLowerCase(), { success: true, txHash: ("0x" + "ab".repeat(32)) as Hex, blockNumber: 1n, actualGasUsed: 1n, actualGasCost: 1n } as any);
    const r = await w.reconcilePendingSends(a.id);
    expect(r).toMatchObject({ held: 1, cleared: [] });
    expect(await w.pendingSends(a.id)).toHaveLength(1);
  });

  it("the op landing later clears it as landed", async () => {
    const { net, w, a, p } = await dropped();
    await net.send(net.sent[net.sent.length - 1]);
    const r = await w.reconcilePendingSends(a.id);
    expect(r.cleared).toEqual([{ userOpHash: p.userOpHash, leaf: p.leaf, epoch: 0, reason: "landed" }]);
    expect(r.held).toBe(0);
    expect(r.warning).toBeUndefined();
  });

  it("its nonce consumed by another op: cleared as foreign, the foreign warning is raised and ordinary sends pause", async () => {
    const { net, w, a, p } = await dropped();
    net.markUsed(a.address, 0n, p.leaf);
    const r = await w.reconcilePendingSends(a.id);
    expect(r.cleared).toEqual([{ userOpHash: p.userOpHash, leaf: p.leaf, epoch: 0, reason: "foreign" }]);
    expect(r.warning).toMatch(new RegExp("WARNING: leaf " + p.leaf + " was used on chain by a UserOp this wallet did not sign"));
    expect((await w.getForeignLeafAlert(a.id)).flagged).toEqual([p.leaf]);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
    // Manual release still works for other entries; nothing is left to release here.
    expect(await w.releasePendingSends(a.id)).toBe(0);
  });

  it("the chain trusting a newer key epoch clears it as rotated", async () => {
    const { net, w, a, p } = await dropped();
    const x = net.accounts.get(a.address)!;
    x.epoch = 1n; x.root = FOREIGN_KEY.root; x.I = FOREIGN_KEY.I;
    const r = await w.reconcilePendingSends(a.id);
    expect(r.cleared).toEqual([{ userOpHash: p.userOpHash, leaf: p.leaf, epoch: 0, reason: "rotated" }]);
  });

  it("unlock reconciles in the background; a chain outage leaves every charge held", async () => {
    const { net, storage, a, p } = await dropped();
    await net.send(net.sent[net.sent.length - 1]);
    net.offline = true;
    const w1 = newWallet(storage, net);
    await w1.unlock(PASS);
    for (let i = 0; i < 50 && w1.lastPendingReconcile() === null; i++) await new Promise((r) => setTimeout(r, 10));
    expect(w1.lastPendingReconcile()).toEqual([]);
    net.offline = false;
    expect(await storage.get(STORAGE_KEYS.app(pendingLedgerName(a.address)))).toBeTruthy();
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    for (let i = 0; i < 100 && w2.lastPendingReconcile() === null; i++) await new Promise((r) => setTimeout(r, 10));
    expect(w2.lastPendingReconcile()![0].cleared).toEqual([{ userOpHash: p.userOpHash, leaf: p.leaf, epoch: 0, reason: "landed" }]);
    expect(await storage.get(STORAGE_KEYS.app(pendingLedgerName(a.address)))).toBeFalsy();
  });

  it("manual release refuses a held charge that could still land, and drops it once its leaf is used on chain", async () => {
    const { net, w, a, p } = await dropped();
    expect(await code(w.releasePendingSends(a.id, [p.userOpHash]))).toBe("PENDING_MAY_LAND");
    expect(await w.pendingSends(a.id)).toHaveLength(1);
    net.markUsed(a.address, 0n, p.leaf);
    expect(await w.releasePendingSends(a.id, [p.userOpHash])).toBe(1);
    expect(await w.pendingSends(a.id)).toEqual([]);
  });
});
