// E-03: a usage report that no transaction on chain backs up must not move the leaf counter or end a key.
import { describe, expect, it } from "vitest";
import { newWallet, PASS, RECIPIENT } from "./helpers/util.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { MemoryStorage } from "../src/storage.ts";

const v = () => 1000n;
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as { code?: string }).code ?? String(e));

async function fresh() {
  const net = new FakeNet();
  const storage = new MemoryStorage();
  const w = newWallet(storage, net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  return { net, storage, w, a };
}

/** The RPC says every ordinary leaf is used; the chain's events (the truth) are unchanged. */
function lieAllUsed(net: FakeNet) {
  const real = net.leafUsage.bind(net);
  net.leafUsage = async (_a, _e, qs) => qs.map((q) => q < 1008);
  return () => { net.leafUsage = real; };
}

describe("E-03: leaf usage claims need proof", () => {
  it("one false 'all used' answer signs nothing, moves nothing, and sends resume when the RPC is honest again", async () => {
    const { net, w, a } = await fresh();
    const before = (await w.getLeafStatus(a.id)).used;
    const honest = lieAllUsed(net);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("CHAIN_UNCONFIRMED");
    expect((await w.getLeafStatus(a.id)).used).toBe(before);
    honest();
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(r.status).toBe("included");
    expect(r.leaf).toBe(before);
    expect((await w.getLeafStatus(a.id)).mustRotate).toBe(false);
    expect(net.reuse).toEqual([]);
  });

  it("the same false answer during the first sync after unlock moves nothing", async () => {
    const { net, storage, a } = await fresh();
    const w2 = newWallet(storage, net, { reconcileOnUnlock: false });
    await w2.unlock(PASS);
    const before = (await w2.getLeafStatus(a.id)).used;
    const honest = lieAllUsed(net);
    expect(await code(w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("CHAIN_UNCONFIRMED");
    honest();
    expect((await w2.getLeafStatus(a.id)).used).toBe(before);
    expect((await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() })).leaf).toBe(before);
  });

  it("a reader that cannot show events still refuses a large unproven jump, and still refuses to sign a leaf reported used", async () => {
    const { net, w, a } = await fresh();
    (net as unknown as { leafUseEvidence?: unknown }).leafUseEvidence = undefined;
    const before = (await w.getLeafStatus(a.id)).used;
    net.markUsed(a.address, 0n, 500);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("CHAIN_UNCONFIRMED");
    expect((await w.getLeafStatus(a.id)).used).toBe(before);
  });

  it("real use by another signer resyncs only when an event backs it; the same claim without events moves nothing", async () => {
    const { net, w, a } = await fresh();
    for (let q = 1; q <= 12; q++) net.markUsed(a.address, 0n, q);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("ROLLBACK_DETECTED");
    expect((await w.getLeafStatus(a.id)).used).toBeGreaterThan(12);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
    expect(net.reuse).toEqual([]);

    const other = await fresh();
    const before = (await other.w.getLeafStatus(other.a.id)).used;
    const real = other.net.leafUsage.bind(other.net);
    other.net.leafUsage = async (_a, _e, qs) => qs.map((q) => q >= 1 && q <= 12);
    expect(await code(other.w.buildAndSend({ accountId: other.a.id, to: RECIPIENT, valueWei: v() }))).toBe("CHAIN_UNCONFIRMED");
    expect((await other.w.getLeafStatus(other.a.id)).used).toBe(before);
    other.net.leafUsage = real;
  });

  it("a small unproven jump is still made, and a later large unproven claim is refused", async () => {
    const { net, w, a } = await fresh();
    (net as unknown as { leafUseEvidence?: unknown }).leafUseEvidence = undefined;
    net.markUsed(a.address, 0n, 2);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("ROLLBACK_DETECTED");
    const afterSmall = (await w.getLeafStatus(a.id)).used;
    expect(afterSmall).toBeGreaterThan(2);
    const real = net.leafUsage.bind(net);
    net.leafUsage = async (_a, _e, qs) => qs.map((q) => q < 1008);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("CHAIN_UNCONFIRMED");
    expect((await w.getLeafStatus(a.id)).used).toBe(afterSmall);
    net.leafUsage = real;
  });

  it("R-01: backup import refuses a large unproven usage report and writes nothing", async () => {
    const { net, w, a } = await fresh();
    const blob = await w.exportBackup(PASS);
    const storage = new MemoryStorage();
    const honest = lieAllUsed(net);
    const w2 = newWallet(storage, net, { reconcileOnUnlock: false });
    expect(await code(w2.importBackup(blob, PASS))).toBe("CHAIN_UNCONFIRMED");
    expect(await storage.get("qms-pq/vault")).toBeNull();
    honest();
    const imported = (await w2.importBackup(blob, PASS)).imported[0]!;
    expect((await w2.getLeafStatus(imported.id)).mustRotate).toBe(false);
    void a;
  });

  it("R-02: recovery refuses a large unproven usage report and does not move the counter", async () => {
    const { net, storage, w, a } = await fresh();
    for (const k of [...storage.data.keys()]) if (k.startsWith("qms-pq/leaf/")) storage.data.delete(k);
    const w2 = newWallet(storage, net, { reconcileOnUnlock: false });
    await w2.unlock(PASS);
    const honest = lieAllUsed(net);
    expect(await code(w2.recoverLeafState(a.id))).toBe("CHAIN_UNCONFIRMED");
    honest();
    expect((await w2.getLeafStatus(a.id)).state).toBe("missing");
    const rec = await w2.recoverLeafState(a.id);
    expect(rec.keys[0]!.next).toBeGreaterThan(0);
    expect((await w2.getLeafStatus(a.id)).mustRotate).toBe(false);
  });

  it("R-04: an unproven used leaf is unverified, not foreign, and does not pause sends", async () => {
    const { net, w, a } = await fresh();
    const real = net.leafUsage.bind(net);
    // Leaf 5 is reported used, but no event shows it. Leaf 1, the next one to sign, is not.
    net.leafUsage = async (addr, epoch, qs) => { const honest = await real(addr, epoch, qs); return qs.map((q, i) => q === 5 || honest[i]!); };
    const report = await w.getLeafUsage(a.id);
    expect(report.foreign).toEqual([]);
    expect(report.unverified).toContain(5);
    expect((await w.getForeignLeafAlert(a.id)).flagged).toEqual([]);
    net.leafUsage = real;
  });
});
