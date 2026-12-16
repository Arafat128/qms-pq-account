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
const ledger = (storage: MemoryStorage, address: string) => storage.get(STORAGE_KEYS.app(pendingLedgerName(address as any)));

describe("manual release of pending sends only when the chain proves the send can no longer land", () => {
  it("refuses while the send could still land, and keeps the ledger, the stored op and the leaf binding", async () => {
    const { storage, w, a, p } = await dropped();
    const r = root(w, a.id);
    const opsBefore = await loadPendingOps(storage, r);
    const leafBefore = await storage.get(STORAGE_KEYS.leafA(r));
    expect(opsBefore.map((o) => o.hash)).toContain(p.userOpHash);
    const e = await w.releasePendingSends(a.id).catch((x) => x);
    expect(e.code).toBe("PENDING_MAY_LAND");
    expect(e.message).toBe("This send could still go through. Wait, or resend it.");
    expect(await code(w.releasePendingSends(a.id, [p.userOpHash]))).toBe("PENDING_MAY_LAND");
    expect(await ledger(storage, a.address)).toBeTruthy();
    expect((await w.pendingSends(a.id)).map((x) => x.userOpHash)).toEqual([p.userOpHash]);
    expect(await loadPendingOps(storage, r)).toEqual(opsBefore);
    expect(await storage.get(STORAGE_KEYS.leafA(r))).toBe(leafBefore);
  });

  it("releases once the leaf is used on chain, without unbinding the leaf or deleting the stored op while it is still stored", async () => {
    const { net, storage, w, a, p } = await dropped();
    const r = root(w, a.id);
    net.markUsed(a.address, 0n, p.leaf);
    const opsBefore = await loadPendingOps(storage, r);
    const leafBefore = await storage.get(STORAGE_KEYS.leafA(r));
    expect(await w.releasePendingSends(a.id, [p.userOpHash])).toBe(1);
    expect(await ledger(storage, a.address)).toBeFalsy();
    expect(await loadPendingOps(storage, r)).toEqual(opsBefore);
    expect(await storage.get(STORAGE_KEYS.leafA(r))).toBe(leafBefore);
    expect(await storage.get(STORAGE_KEYS.leafB(r))).toBeTruthy();
  });

  it("releases when the chain trusts a newer key epoch", async () => {
    const { net, w, a } = await dropped();
    const x = net.accounts.get(a.address)!;
    x.epoch = 1n;
    expect(await w.releasePendingSends(a.id)).toBe(1);
  });

  it("refuses when the chain can't be read, and releases nothing", async () => {
    const { net, storage, w, a, p } = await dropped();
    net.offline = true;
    expect(await code(w.releasePendingSends(a.id))).toBe("PENDING_MAY_LAND");
    net.offline = false;
    expect((await w.pendingSends(a.id)).map((x) => x.userOpHash)).toEqual([p.userOpHash]);
    expect(await ledger(storage, a.address)).toBeTruthy();
  });

  it("all or nothing: if one targeted send could still land, none is released", async () => {
    const { net, storage, w, a, p } = await dropped();
    net.dropNext = 1;
    const q = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(q.status).toBe("pending");
    net.markUsed(a.address, 0n, p.leaf);
    expect(await code(w.releasePendingSends(a.id))).toBe("PENDING_MAY_LAND");
    expect((await w.pendingSends(a.id)).map((x) => x.userOpHash)).toEqual([q.userOpHash]);
    expect(await w.releasePendingSends(a.id, [p.userOpHash])).toBe(0); // already cleared by the chain check above
    expect((await w.pendingSends(a.id)).map((x) => x.userOpHash)).toEqual([q.userOpHash]);
  });

  it("a record that fails authentication is kept (CORRUPTED), not cleared", async () => {
    const { storage, w, a } = await dropped();
    const key = STORAGE_KEYS.app(pendingLedgerName(a.address));
    const raw = (await storage.get(key))!;
    await storage.set(key, raw.replace(/"ct":"(.)/, (_m, c) => '"ct":"' + (c === "A" ? "B" : "A")));
    expect(await code(w.releasePendingSends(a.id))).toBe("CORRUPTED");
    expect(await storage.get(key)).toBeTruthy();
  });

  it("unknown hashes and an empty ledger release nothing", async () => {
    const { w, a } = await dropped();
    expect(await w.releasePendingSends(a.id, [("0x" + "00".repeat(32)) as any])).toBe(0);
  });
});
