import { describe, expect, it } from "vitest";
import { CANCEL_ONLY_LEAVES_START, NORMAL_LEAVES, RESTORE_SKIP_SPAN } from "../src/constants.ts";
import { MemoryStorage } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

const PROD = { restoreSkipSpan: RESTORE_SKIP_SPAN, resyncJitterSpan: 32 };
let ctr = 1n;
const v = () => ctr++;

async function backedUp(net: FakeNet, sends: number) {
  const w = newWallet(new MemoryStorage(), net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  for (let i = 0; i < sends; i++) await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  return { w, a, blob: await w.exportBackup(PASS2) };
}

describe("restores from one backup get separate random leaf ranges", () => {
  it("each import lands on a random leaf in [base, base + 128) above chain + margin", async () => {
    const net = new FakeNet();
    const { blob } = await backedUp(net, 2);
    const starts: number[] = [];
    for (let i = 0; i < 6; i++) {
      const d = newWallet(new MemoryStorage(), net, PROD);
      const res = await d.importBackup(blob, PASS2);
      const base = Math.max(res.imported[0].backupNext, res.imported[0].onchainMaxUsed + 1) + 16;
      expect(res.imported[0].nextLeaf).toBeGreaterThanOrEqual(base);
      expect(res.imported[0].nextLeaf).toBeLessThan(base + RESTORE_SKIP_SPAN);
      starts.push(res.imported[0].nextLeaf);
    }
    expect(new Set(starts).size).toBeGreaterThan(1);
  }, 120_000);

  it("two restored devices signing in turn never reuse a leaf, including after a dropped (never included) op", async () => {
    const net = new FakeNet();
    const { blob } = await backedUp(net, 1);
    const A = newWallet(new MemoryStorage(), net, PROD), B = newWallet(new MemoryStorage(), net, PROD);
    const ia = (await A.importBackup(blob, PASS2)).imported[0], ib = (await B.importBackup(blob, PASS2)).imported[0];
    const devices = [{ w: A, id: ia.id }, { w: B, id: ib.id }];
    for (let i = 0; i < 24; i++) {
      const d = devices[i % 2];
      if (i % 5 === 3) net.dropNext = 1;
      try { await d.w.buildAndSend({ accountId: d.id, to: RECIPIENT, valueWei: v() }); }
      catch (e) {
        const c = (e as { code?: string }).code;
        // R5-1: each device pauses on the other's leaves; this test plays an owner who acknowledges every time.
        if (c === "FOREIGN_SIGNER") { await d.w.acknowledgeForeignLeaves(d.id); }
        else if (c !== "ROLLBACK_DETECTED") throw e;
      }
      net.dropNext = 0;
      expect(net.reuse).toEqual([]);
    }
  }, 120_000);

  it("the random skip never pushes past the last ordinary leaf on its own", async () => {
    const net = new FakeNet();
    const { a, blob } = await backedUp(net, 0);
    for (let q = 0; q < NORMAL_LEAVES - 20; q++) net.markUsed(a.address, 0n, q);
    const d = newWallet(new MemoryStorage(), net, PROD);
    const imp = (await d.importBackup(blob, PASS2)).imported[0];
    const base = NORMAL_LEAVES - 21 + 1 + 16;
    expect(imp.nextLeaf).toBeGreaterThanOrEqual(base);
    // Unmined-signature gap: 32 past the highest used leaf lands past the ordinary leaves here; ordinary sends stop.
    expect(imp.nextLeaf).toBeLessThanOrEqual(CANCEL_ONLY_LEAVES_START + 8);
  }, 60_000);
});
