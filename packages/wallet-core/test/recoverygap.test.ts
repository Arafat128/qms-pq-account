import { describe, expect, it } from "vitest";
import { RECOVERY_LEAF_GAP, NORMAL_LEAVES } from "../src/constants.ts";
import { MemoryStorage } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

// Outside review: an op signed after the last backup, never mined, then storage wiped. The chain cannot show it, so
// every recovery skips RECOVERY_LEAF_GAP ordinary leaves past the highest leaf seen and blocks unproven propose and
// cancel-only slots.
let ctr = 1n;
const v = () => ctr++;
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };
const PASS2 = "correct horse battery staple 42";

async function device() {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }); // deploys, leaf 0
  return { net, storage, w, a };
}

describe("unmined-signature gap on recovery", () => {
  it("the gap is 32 and fits the ordinary leaves", () => {
    expect(RECOVERY_LEAF_GAP).toBe(32);
    expect(RECOVERY_LEAF_GAP).toBeLessThan(NORMAL_LEAVES);
  });

  it("old backup + unmined ops signed after it + wiped storage: the restore skips past those leaves", async () => {
    const { net, w, a } = await device();
    const old = await w.exportBackup(PASS2);
    // Three sends signed after the backup, accepted by the bundler but never mined; then the store is wiped.
    const unmined: number[] = [];
    for (let i = 0; i < 3; i++) { net.dropNext = 1; unmined.push((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() })).leaf); }
    const w2 = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const imp = (await w2.importBackup(old, PASS2)).imported[0];
    expect(imp.nextLeaf).toBeGreaterThan(Math.max(...unmined));
    expect(imp.skippedLeaves).toBeGreaterThanOrEqual(RECOVERY_LEAF_GAP);
    // Even if those unmined ops land later, the restored device never signs their leaves.
    const r = await w2.buildAndSend({ accountId: imp.id, to: RECIPIENT, valueWei: v() });
    expect(unmined).not.toContain(r.leaf);
    expect(r.leaf).toBeGreaterThanOrEqual(imp.nextLeaf);
  }, 60_000);

  it("wiped leaf records with an unmined op whose stored op is also gone: recoverLeafState skips the gap and reports it", async () => {
    const { net, storage, w, a } = await device();
    net.dropNext = 1;
    const stuck = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(stuck.status).toBe("pending");
    for (const k of [...(storage as any).data.keys()]) if (/leaf|pendop|rotop/.test(k)) (storage as any).data.delete(k);
    const w2 = newWallet(storage, net, { reconcileOnUnlock: false });
    await w2.unlock(PASS);
    expect(await code(w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("LEAF_STATE");
    const rec = await w2.recoverLeafState(a.id);
    expect(rec.keys[0].next).toBeGreaterThan(stuck.leaf);
    expect(rec.keys[0].skippedLeaves).toBeGreaterThanOrEqual(RECOVERY_LEAF_GAP);
    expect(rec.keys[0].blockedProposeLeaves).toHaveLength(8);
    expect(rec.keys[0].blockedCancelLeaves).toEqual([]);
    expect(rec.warning).toMatch(/Cancel-only slots.*stay usable/);
    expect(rec.warning).toMatch(/skipped/);
    await w2.acknowledgeForeignLeaves(a.id).catch(() => 0);
    const r = await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }).catch((e) => e);
    if (r.leaf !== undefined) expect(r.leaf).toBeGreaterThan(stuck.leaf);
    expect(net.reuse).toEqual([]);
  }, 60_000);

  it("two-device merge: importing a backup into a vault whose device signed unmined ops keeps the gap and reports skipped leaves", async () => {
    const { net, w, a } = await device();
    const blob = await w.exportBackup(PASS2);
    const st = new MemoryStorage();
    const d = newWallet(st, net, { reconcileOnUnlock: false });
    await d.importBackup(blob, PASS2);
    const id = d.listAccounts()[0].id;
    net.dropNext = 1;
    const unmined = await d.buildAndSend({ accountId: id, to: RECIPIENT, valueWei: v() });
    const res = await d.importBackup(blob, PASS2);
    const imp = res.imported[0];
    expect(imp.nextLeaf).toBeGreaterThan(unmined.leaf);
    expect(typeof imp.skippedLeaves).toBe("number");
    expect(res.warning).toMatch(/skipped/);
    // The device's own stored op still binds its leaf, so that leaf is never picked again.
    const again = await d.importBackup(blob, PASS2);
    // A repeated import never moves backwards and never reuses the unmined leaf (it may skip the usual margin again).
    expect(again.imported[0].nextLeaf).toBeGreaterThanOrEqual(imp.nextLeaf);
    expect(again.imported[0].nextLeaf).toBeGreaterThan(unmined.leaf);
    expect(net.reuse).toEqual([]);
  }, 60_000);
});
