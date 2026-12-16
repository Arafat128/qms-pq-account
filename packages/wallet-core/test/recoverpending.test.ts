import { describe, expect, it } from "vitest";
import { MemoryStorage, STORAGE_KEYS } from "../src/storage.ts";
import { pendingLedgerName } from "../src/wallet.ts";
import { loadPendingOps } from "../src/pendingops.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

let ctr = 1n;
const v = () => ctr++;
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };
const root = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active").root.slice(2);

async function dropped() {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  net.dropNext = 1;
  const p = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  expect(p.status).toBe("pending");
  return { net, storage, w, a, p };
}
async function tamper(storage: MemoryStorage, address: string) {
  const key = STORAGE_KEYS.app(pendingLedgerName(address as any));
  const raw = (await storage.get(key))!;
  await storage.set(key, raw.replace(/"ct":"(.)/, (_m, c) => '"ct":"' + (c === "A" ? "B" : "A")));
  return key;
}

describe("recoverPendingLedger: a damaged pending-send record is rebuilt from stored ops and chain proof", () => {
  it("rebuilds the hold of a send that could still land, keeps its leaf and stored op, and sends count it again", async () => {
    const { storage, w, a, p } = await dropped();
    const r = root(w, a.id);
    const key = await tamper(storage, a.address);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("CORRUPTED");
    const opsBefore = await loadPendingOps(storage, r);
    const leafBefore = [await storage.get(STORAGE_KEYS.leafA(r)), await storage.get(STORAGE_KEYS.leafB(r))];
    expect(await w.recoverPendingLedger(a.id)).toEqual({ accountId: a.id, rebuilt: true, held: 1, cleared: expect.any(Number) });
    expect((await w.pendingSends(a.id)).map((x) => x.userOpHash)).toEqual([p.userOpHash]);
    expect(BigInt((await w.pendingSends(a.id))[0].valueWei)).toBe(v() - 1n);
    expect(await loadPendingOps(storage, r)).toEqual(opsBefore);
    expect([await storage.get(STORAGE_KEYS.leafA(r)), await storage.get(STORAGE_KEYS.leafB(r))]).toEqual(leafBefore);
    expect(await storage.get(key)).toBeTruthy();
    expect(await code(w.releasePendingSends(a.id))).toBe("PENDING_MAY_LAND");
  });

  it("drops the hold only when the chain shows the leaf used, and the leaf stays used", async () => {
    const { net, storage, w, a, p } = await dropped();
    await tamper(storage, a.address);
    net.markUsed(a.address, 0n, p.leaf);
    const res = await w.recoverPendingLedger(a.id);
    expect(res).toMatchObject({ rebuilt: true, held: 0 });
    expect(await w.pendingSends(a.id)).toEqual([]);
    const [used] = await net.leafUsage(a.address, 0n, [p.leaf]);
    expect(used).toBe(true);
  });

  it("a bound leaf whose stored op is gone and that the chain does not show settled keeps the record blocked", async () => {
    const { storage, w, a } = await dropped();
    const r = root(w, a.id);
    const key = await tamper(storage, a.address);
    const damaged = await storage.get(key);
    await storage.remove(STORAGE_KEYS.pendingOps(r));
    expect(await code(w.recoverPendingLedger(a.id))).toBe("CORRUPTED");
    expect(await storage.get(key)).toBe(damaged);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("CORRUPTED");
  });

  it("a bound leaf whose stored op is gone is cleared once the chain shows it used", async () => {
    const { net, storage, w, a, p } = await dropped();
    await storage.remove(STORAGE_KEYS.pendingOps(root(w, a.id)));
    await tamper(storage, a.address);
    net.markUsed(a.address, 0n, p.leaf);
    expect(await w.recoverPendingLedger(a.id)).toMatchObject({ rebuilt: true, held: 0 });
    expect(await w.pendingSends(a.id)).toEqual([]);
  });

  it("a chain outage changes nothing", async () => {
    const { net, storage, w, a } = await dropped();
    const key = await tamper(storage, a.address);
    const damaged = await storage.get(key);
    net.offline = true;
    expect(await code(w.recoverPendingLedger(a.id))).not.toBe("ok");
    net.offline = false;
    expect(await storage.get(key)).toBe(damaged);
  });

  it("a healthy record is left alone", async () => {
    const { w, a, p } = await dropped();
    expect(await w.recoverPendingLedger(a.id)).toMatchObject({ rebuilt: false, held: 1 });
    expect((await w.pendingSends(a.id)).map((x) => x.userOpHash)).toEqual([p.userOpHash]);
  });
});
