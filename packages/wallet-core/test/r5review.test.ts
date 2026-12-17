import { describe, expect, it } from "vitest";
import { type Hex } from "viem";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "../src/bytes.ts";
import { BundlerRejection } from "../src/errors.ts";
import { WALLET_LMOTS, WALLET_LMS, buildTree, lmsSignAt, lmsVerify, treeRoot } from "../src/lms.ts";
import { EoaSelfBundler } from "../src/bundlers.ts";
import { loadPendingOps } from "../src/pendingops.ts";
import { loadRotationOps } from "../src/rotops.ts";
import { MemoryStorage, STORAGE_KEYS } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

// Regression tests for the R5 adversarial review PoCs (F1a-c, G1a-b, F2, F3, F4, F5, F7). Each PoC used to show a
// one-time-key reuse, a dropped charge or a false "included"; each now has to fail safe.
let ctr = 1n;
const v = () => ctr++;
const FOREIGN_KEY = { I: ("0x" + "77".repeat(16)) as Hex, root: ("0x" + "66".repeat(32)) as Hex };
const activeRoot = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active").root.slice(2);
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };

async function fresh(net = new FakeNet(), storage = new MemoryStorage(), extra: any = {}) {
  const w = newWallet(storage, net, { reconcileOnUnlock: false, ...extra });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  return { net, storage, w, a };
}

/** All ordinary and propose leaves used, a foreign proposal pending, and our cancel on a cancel-only leaf stuck. */
async function stuckCancel() {
  const f = await fresh();
  const root = activeRoot(f.w, f.a.id);
  const used = await f.net.leafUsage(f.a.address, 0n, Array.from({ length: 1016 }, (_, i) => i));
  for (let q = 0; q < 1016; q++) if (!used[q]) f.net.markUsed(f.a.address, 0n, q);
  await (f.w as any).s.leaves.fastForward(root, 0, 1016);
  f.net.accounts.get(f.a.address)!.pending = { ...FOREIGN_KEY, executeAfter: f.net.now + 3600 };
  f.net.dropNext = 1;
  const r1 = await f.w.cancelRotation(f.a.id);
  expect(r1.status).toBe("pending");
  expect(r1.leaf).toBeGreaterThanOrEqual(1016);
  return { ...f, root, r1 };
}

describe("R5 review HIGH-1: propose and cancel-only leaves are never signed twice", () => {
  for (const damage of ["deleted", "garbage"] as const) {
    it("F1" + (damage === "deleted" ? "a" : "b") + ": " + damage + " leaf records fail closed; recovery rebinds the stuck cancel and it is resent, not re-signed", async () => {
      const { net, storage, a, root, r1 } = await stuckCancel();
      if (damage === "deleted") { await storage.remove(STORAGE_KEYS.leafA(root)); await storage.remove(STORAGE_KEYS.leafB(root)); }
      else { await storage.set(STORAGE_KEYS.leafA(root), "{}"); await storage.set(STORAGE_KEYS.leafB(root), "{}"); }
      const w2 = newWallet(storage, net, { reconcileOnUnlock: false });
      await w2.unlock(PASS);
      net.maxFee *= 2n;
      const sent = net.sent.length;
      expect(await code(w2.cancelRotation(a.id))).toBe("LEAF_STATE");
      expect(await code(w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("LEAF_STATE");
      expect(net.sent.length).toBe(sent);
      const rec = await w2.recoverLeafState(a.id);
      expect(rec.keys[0].rebound).toContain(r1.leaf);
      const l = await (w2 as any).s.leaves.load(root);
      expect(l.state.signed[r1.leaf]).toBe(r1.userOpHash.slice(2));
      const r2 = await w2.cancelRotation(a.id);
      expect(r2.leaf).toBe(r1.leaf);
      expect(r2.userOpHash).toBe(r1.userOpHash);
      expect(net.reuse).toEqual([]);
    }, 120_000);
  }

  it("F1c / G1a: a restore from a backup made before a stuck proposal never takes the old device's proposal slot", async () => {
    const { net, w, a } = await fresh();
    const backup = await w.exportBackup(PASS);
    net.dropNext = 1;
    const p1 = await w.executeRotation(a.id, { allowStaleBackup: true });
    expect(p1.send!.status).toBe("pending");
    const w2 = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const imp = (await w2.importBackup(backup, PASS)).imported[0];
    // Unmined-signature gap: the restored device holds every unproven proposal slot back, then rotates on one of them,
    // skipping the old device's first choice (its peer order), so the stuck proposal's slot is never re-signed.
    expect(imp.blockedProposeLeaves).toHaveLength(8);
    const p2 = await w2.executeRotation(imp.id, { allowStaleBackup: true });
    expect(p2.send!.leaf).toBeGreaterThanOrEqual(1008);
    expect(p2.send!.leaf).toBeLessThan(1016);
    expect(p2.send!.leaf).not.toBe(p1.send!.leaf);
    expect(net.reuse).toEqual([]);
  }, 120_000);

  it("G1b: the original and a device restored from its backup never pick the same proposal slot", async () => {
    const { net, w, a } = await fresh();
    const backup = await w.exportBackup(PASS);
    const w2 = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const imp = (await w2.importBackup(backup, PASS)).imported[0];
    net.dropNext = 1;
    const p1 = await w.executeRotation(a.id, { allowStaleBackup: true });
    expect(p1.send!.leaf).toBeGreaterThanOrEqual(1008);
    const p2 = await w2.executeRotation(imp.id, { allowStaleBackup: true });
    expect(p2.send!.leaf).not.toBe(p1.send!.leaf);
    expect(net.reuse).toEqual([]);
  }, 120_000);

  it("a stored op whose binding is missing is re-bound on the next sync, so its leaf is never picked again", async () => {
    const { net, storage, w, a, root, r1 } = await stuckCancel();
    // Simulate a lost binding in otherwise valid records (for example an old copy written back).
    const st = (await (w as any).s.leaves.load(root)).state;
    delete st.signed[r1.leaf];
    await (w as any).s.leaves.write({ ...st, seq: st.seq + 1 });
    const w2 = newWallet(storage, net, { reconcileOnUnlock: false });
    await w2.unlock(PASS);
    const r2 = await w2.cancelRotation(a.id);
    expect(r2.leaf).toBe(r1.leaf);
    expect(net.reuse).toEqual([]);
    expect((await loadRotationOps(storage, root)).length).toBeGreaterThan(0);
  }, 120_000);
});

describe("R5 review HIGH-2 / MED-1 / MED-6: only the chain settles a send", () => {
  it("F7: a bundler's false 'rejected' keeps the op pending with its charge held, and tells the owner not to resend", async () => {
    const net = new FakeNet();
    let lie = false;
    const liar: any = {
      supportedEntryPoints: () => net.supportedEntryPoints(), gasPrice: () => net.gasPrice(), estimate: () => net.estimate(),
      send: async (o: any) => { if (lie) { lie = false; throw new BundlerRejection("AA23 reverted (fake)"); } return net.send(o); },
      receipt: (h: Hex) => net.receipt(h),
    };
    const { w, a } = await fresh(net, new MemoryStorage(), { bundler: liar });
    lie = true;
    const first = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 777n });
    expect(first.status).toBe("pending");
    expect(first.warning).toMatch(/Do not send it again/);
    expect((await w.pendingSends(a.id)).map((p) => p.userOpHash)).toEqual([first.userOpHash]);
  }, 60_000);

  it("F2: a receipt from one bundler that the chain does not confirm is ignored; the charge and stored op stay", async () => {
    const net = new FakeNet();
    const liar: any = {
      supportedEntryPoints: () => net.supportedEntryPoints(), gasPrice: () => net.gasPrice(), estimate: () => net.estimate(),
      send: async (o: any) => { net.dropNext++; return net.send(o); }, // accepts, never includes
      receipt: async (h: Hex) => ({ userOpHash: h, success: true, actualGasUsed: 1n, actualGasCost: 1n, txHash: ("0x" + "ab".repeat(32)) as Hex, blockNumber: 1n }),
    };
    const { w, a, storage } = await fresh(net, new MemoryStorage(), { bundlers: [net, liar] });
    net.dropNext = 1;
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 5n });
    expect(r.status).toBe("pending");
    expect(r.warning).toMatch(/does not confirm/);
    expect(await w.pendingSends(a.id)).toHaveLength(1);
    expect(await loadPendingOps(storage, activeRoot(w, a.id))).toHaveLength(1);
    expect((await net.leafUsage(a.address, 0n, [r.leaf]))[0]).toBe(false);
  }, 60_000);

  it("F3: a self-bundle the chain cannot confirm is not 'included'; the leaf is unverified and ordinary sends pause", async () => {
    const net = new FakeNet();
    let acct: any;
    const self: any = {
      address: "0x00000000000000000000000000000000000000bb",
      submit: async (op: any) => { const q = Number((op.nonce >> 64n) & 0xffffffffn); net.markUsed(acct, 0n, q); return { txHash: ("0x" + "cd".repeat(32)) as Hex, blockNumber: net.block, success: false }; },
    };
    const { w, a } = await fresh(net, new MemoryStorage(), { selfBundler: self, censorshipBlocks: 1, receiptTimeoutMs: 400 });
    acct = a.address;
    (net as any).landedUserOps = async () => { throw new Error("logs unavailable"); };
    net.dropNext = 1;
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 5n });
    expect(r.status).toBe("pending");
    expect((await w.getForeignLeafAlert(a.id)).unverified).toContain(r.leaf);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 6n }))).toBe("LEAF_UNVERIFIED");
  }, 60_000);
});

describe("R5 review MED-5 / LOW-7", () => {
  it("F4: export refuses while leaf records are damaged; after recovery the backup carries the binding and the stored op", async () => {
    const { net, storage, w, a, root, r1 } = await stuckCancel();
    await storage.set(STORAGE_KEYS.leafA(root), "{}");
    await storage.set(STORAGE_KEYS.leafB(root), "{}");
    expect(await code(w.exportBackup(PASS))).toBe("LEAF_STATE");
    await w.recoverLeafState(a.id);
    const blob = await w.exportBackup(PASS);
    const s2 = new MemoryStorage();
    const w2 = newWallet(s2, net, { reconcileOnUnlock: false });
    await w2.importBackup(blob, PASS);
    expect((await (w2 as any).s.leaves.load(root)).state.signed[r1.leaf]).toBe(r1.userOpHash.slice(2));
    expect((await loadRotationOps(s2, root)).map((o) => o.leaf)).toEqual([r1.leaf]);
  }, 120_000);

  it("F5: a used leaf with unreadable logs pauses ordinary sends (LEAF_UNVERIFIED); readable logs later show it was foreign", async () => {
    const { net, w, a } = await fresh();
    net.dropNext = 1;
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 5n });
    net.markUsed(a.address, 0n, r.leaf);
    const realLogs = net.landedUserOps.bind(net);
    (net as any).landedUserOps = async () => { throw new Error("logs unavailable"); };
    const rep = await w.reconcilePendingSends(a.id);
    expect(rep.cleared[0].reason).toBe("unverified");
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 6n }))).toBe("LEAF_UNVERIFIED");
    (net as any).landedUserOps = realLogs;
    expect(await w.getForeignLeafAlert(a.id)).toMatchObject({ flagged: [r.leaf], unverified: [] });
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 6n }))).toBe("FOREIGN_SIGNER");
  }, 60_000);
});

describe("R5 review INFO: deterministic re-signing is pinned", () => {
  it("LMS signing of a fixed (I, seed, leaf, message) matches the known answer", () => {
    const I = new Uint8Array(16).fill(3), seed = new Uint8Array(32).fill(9), msg = new Uint8Array(32).fill(5);
    const t = buildTree(I, seed, WALLET_LMS, WALLET_LMOTS);
    const sig = lmsSignAt(I, seed, t, 7, msg, WALLET_LMS, WALLET_LMOTS, 256);
    // Regression pin (computed by this implementation, which the RFC 8554 vectors in lms tests validate): any change to
    // signing would break resending a write-ahead op on the same leaf with an identical signature.
    expect(bytesToHex(sha256(sig))).toBe("56774d1dcf32ad75cdfcbe7267a5921b71b52bfdefb04edb4c26fea4a087aa55");
    expect(lmsVerify({ lmsType: WALLET_LMS.type, lmotsType: WALLET_LMOTS.type, I, root: treeRoot(t) }, msg, sig)).toBe(true);
    expect(bytesToHex(lmsSignAt(I, seed, t, 7, msg, WALLET_LMS, WALLET_LMOTS, 256))).toBe(bytesToHex(sig));
  }, 60_000);
});

describe("R5 review LOW-10: self-bundle gas-price cap", () => {
  const op: any = { sender: "0x" + "11".repeat(20), nonce: 0n, callData: "0x", callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n, maxFeePerGas: 100n, maxPriorityFeePerGas: 1n, signature: "0x" };
  const rpc = (gasPrice: bigint, calls: string[]) => async (_u: string, init: { body: string }) => {
    const { id, method } = JSON.parse(init.body);
    calls.push(method);
    const result = method === "eth_chainId" ? "0x4c18" : method === "eth_estimateGas" ? "0x5208" : method === "eth_gasPrice" ? "0x" + gasPrice.toString(16) : null;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200, headers: { "content-type": "application/json" } });
  };
  for (const [name, price, cap] of [["above the op's own maxFeePerGas", 101n, undefined], ["above the configured cap", 60n, 50n], ["zero", 0n, undefined]] as const) {
    it("refuses before sending when the network gas price is " + name, async () => {
      const calls: string[] = [];
      const b = new EoaSelfBundler({ rpcUrl: "http://rpc.test", account: { address: "0x00000000000000000000000000000000000000bb" } as any, fetch: rpc(price, calls), maxGasPriceWei: cap });
      await expect(b.submit(op)).rejects.toMatchObject({ rejected: true });
      expect(calls).not.toContain("eth_sendRawTransaction");
    });
  }
});
