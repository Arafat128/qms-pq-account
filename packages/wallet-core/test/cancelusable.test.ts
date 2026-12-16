import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { encodeFunctionData } from "viem";
import { ACCOUNT_ABI } from "../src/index.ts";
import { MemoryStorage } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

// Cancel-only slots (1016-1023) stay usable after recovery: PQAccountV2 accepts only cancelKeyRotation there, so the
// owner keeps the anti-theft cancel. Propose slots stay blocked.
const PASS2 = "correct horse battery staple 42";
const FOREIGN = { I: ("0x" + "77".repeat(16)) as Hex, root: ("0x" + "66".repeat(32)) as Hex };
const CANCEL_SEL = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "cancelKeyRotation" }).slice(0, 10);
let ctr = 1n;

async function deployed() {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: ctr++ });
  return { net, storage, w, a };
}
const rootOf = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active").root.slice(2);

describe("cancel-only slots stay usable after recovery", () => {
  it("a restored device can still cancel a thief's pending proposal, on a cancel-only slot once ordinary leaves are gone", async () => {
    const { net, w, a } = await deployed();
    const blob = await w.exportBackup(PASS2);
    const d = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const imp = (await d.importBackup(blob, PASS2)).imported[0];
    expect(imp.blockedCancelLeaves).toEqual([]);
    expect(imp.blockedProposeLeaves).toHaveLength(8);
    expect(d.listAccounts()).toHaveLength(1);
    const root = rootOf(d, imp.id);
    const st = (await (d as any).s.leaves.load(root)).state;
    for (let q = 1016; q < 1024; q++) expect(st.signed[q]).toBeUndefined();
    // Ordinary leaves are used up, so the cancel has to take a cancel-only slot.
    for (let q = 0; q < 1008; q++) net.markUsed(a.address, 0n, q);
    await (d as any).s.leaves.fastForward(root, 0, 1008);
    net.accounts.get(a.address)!.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    const r = await d.cancelRotation(imp.id);
    expect(r.status).toBe("included");
    expect(r.leaf).toBeGreaterThanOrEqual(1016);
    expect(r.leaf).toBeLessThanOrEqual(1023);
    expect(net.accounts.get(a.address)!.pending).toBeNull();
    expect(net.sent.at(-1)!.callData.slice(0, 10)).toBe(CANCEL_SEL);
    expect(net.reuse).toEqual([]);
  }, 60_000);

  it("after recoverLeafState, cancel-only slots are free and a thief's proposal can be cancelled", async () => {
    const { net, storage, w, a } = await deployed();
    for (const k of [...(storage as any).data.keys()]) if (k.startsWith("qms-pq/leaf/")) (storage as any).data.delete(k);
    const d = newWallet(storage, net, { reconcileOnUnlock: false });
    await d.unlock(PASS);
    const rec = await d.recoverLeafState(a.id);
    expect(rec.keys[0].blockedCancelLeaves).toEqual([]);
    expect(rec.keys[0].blockedProposeLeaves).toHaveLength(8);
    const root = rootOf(d, a.id);
    for (let q = 0; q < 1008; q++) net.markUsed(a.address, 0n, q);
    await (d as any).s.leaves.fastForward(root, 0, 1008);
    net.accounts.get(a.address)!.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    const r = await d.cancelRotation(a.id);
    expect(r.status).toBe("included");
    expect(r.leaf).toBeGreaterThanOrEqual(1016);
    expect(net.reuse).toEqual([]);
  }, 60_000);

  it("a cancel-only slot bound by a stored op is not picked again; unbound ones are preferred in per-install order", async () => {
    const { net, w, a } = await deployed();
    const blob = await w.exportBackup(PASS2);
    const d = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const imp = (await d.importBackup(blob, PASS2)).imported[0];
    const root = rootOf(d, imp.id);
    for (let q = 0; q < 1008; q++) net.markUsed(a.address, 0n, q);
    await (d as any).s.leaves.fastForward(root, 0, 1008);
    net.accounts.get(a.address)!.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    net.dropNext = 1;
    const c1 = await d.cancelRotation(imp.id);
    expect(c1.status).toBe("pending");
    expect(c1.leaf).toBeGreaterThanOrEqual(1016);
    // Same stored cancel is resent, not replaced on another slot.
    const c2 = await d.cancelRotation(imp.id);
    expect(c2.leaf).toBe(c1.leaf);
    expect(c2.userOpHash).toBe(c1.userOpHash);
    expect(net.reuse).toEqual([]);
  }, 60_000);
});
