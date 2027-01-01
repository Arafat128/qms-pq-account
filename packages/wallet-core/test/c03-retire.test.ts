// C-03: a key is retired at once when the chain shows a newer key, but its seed is erased only after the change is
// confirmed; a false or reorganised answer is undone instead of losing the key the chain still trusts.
import { describe, expect, it } from "vitest";
import { newWallet, PASS, PASS2, RECIPIENT } from "./helpers/util.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { MemoryStorage } from "../src/storage.ts";
import type { AccountChainState } from "../src/chain.ts";

const v = () => 1000n;

async function rotated() {
  const net = new FakeNet();
  const storage = new MemoryStorage();
  const w = newWallet(storage, net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  for (let i = 0; i < 3; i++) await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  await w.planRotation(a.id);
  await w.exportBackup(PASS2);
  await w.executeRotation(a.id);
  net.now += 172800;
  expect((await w.executeRotation(a.id)).phase).toBe("finalized");
  return { net, storage, w, a };
}
const key0 = (w: unknown) => (w as any).s.data.accounts[0].keys.find((k: any) => k.epoch === 0);

describe("C-03: old key kept until the rotation is confirmed", () => {
  it("a false 'new key active' answer does not erase the key the chain still trusts; the wallet goes back when the RPC is honest", async () => {
    const net = new FakeNet();
    const storage = new MemoryStorage();
    const w = newWallet(storage, net, { reconcileOnUnlock: false });
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    const plan = await w.planRotation(a.id);
    const real = net.accountState.bind(net);
    net.accountState = async (addr): Promise<AccountChainState> => ({ ...(await real(addr)), epoch: 1n, I: plan.newI, root: plan.newRoot, pending: null });
    // Whatever happens while the RPC lies, the old seed must survive.
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }).catch(() => undefined);
    expect(key0(w).seed).not.toBeNull();
    net.accountState = real;
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(r).toMatchObject({ status: "included", epoch: 0 });
    expect(w.listAccounts()[0]!.epoch).toBe(0);
    expect(net.reuse).toEqual([]);
  });

  it("after a real rotation the old seed is kept, survives lock and unlock, and is erased once the chain clock has moved on", async () => {
    const { net, storage, w, a } = await rotated();
    expect(key0(w)).toMatchObject({ status: "retired" });
    expect(key0(w).seed).not.toBeNull();
    w.lock();
    const w2 = newWallet(storage, net, { reconcileOnUnlock: false });
    await w2.unlock(PASS);
    await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(key0(w2).seed).not.toBeNull();
    net.now += 301;
    await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(key0(w2).seed).toBeNull();
    expect(net.reuse).toEqual([]);
  });

  it("a reorg that undoes the finalize within the wait brings the old key back, and its counter never went down", async () => {
    const { net, w, a } = await rotated();
    const k0 = key0(w);
    const before = (await w.getLeafStatus(a.id)).used;
    // The chain shows epoch 0 again (the finalize's block was reorganised away).
    const real = net.accountState.bind(net);
    net.accountState = async (addr) => ({ ...(await real(addr)), epoch: 0n, I: k0.I, root: k0.root });
    await w.getAccountStatus(a.id).catch(() => undefined);
    await w.planRotation(a.id).catch(() => undefined);
    expect(w.listAccounts()[0]!.epoch).toBe(0);
    expect(key0(w)).toMatchObject({ status: "active" });
    expect((await w.getLeafStatus(a.id)).used).toBeGreaterThanOrEqual(3);
    void before;
  });

  it("with a fallback RPC that disagrees, the old seed is not erased", async () => {
    const { net, w, a } = await rotated();
    (net as any).crossCheckedAccountState = async (addr: any) => ({ states: [await net.accountState(addr)], disagreements: ["RPC backup shows a different key for this account"], checked: 2 });
    net.now += 1000;
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(key0(w).seed).not.toBeNull();
    (net as any).crossCheckedAccountState = async (addr: any) => { const s = await net.accountState(addr); return { states: [s, s], disagreements: [], checked: 2 }; };
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(key0(w).seed).toBeNull();
  });

  it("a vault saved after a rotation still opens, and the retired key's secret is still held", async () => {
    const { storage, net, w } = await rotated();
    w.lock();
    const raw = await storage.get("qms-pq/vault");
    expect(raw).toBeTruthy();
    const w2 = newWallet(storage, net, { reconcileOnUnlock: false });
    await w2.unlock(PASS);
    expect(w2.listAccounts().length).toBe(1);
    expect(key0(w2).seed).not.toBeNull();
    expect(key0(w2).status).toBe("retired");
  });

  it("R-03: a reader that always cross-checks, but has only one RPC answer, still erases after the single-RPC wait", async () => {
    const { net, storage, w, a } = await rotated();
    // Same shape as the extension reader: crossCheckedAccountState exists, and with no fallback it returns one answer.
    (net as any).crossCheckedAccountState = async (addr: any) => ({ states: [await net.accountState(addr)], disagreements: [], checked: 1 });
    // Main erases the secret at rotation. This branch must still hold it before the wait and the second read.
    expect(key0(w).status).toBe("retired");
    expect(key0(w).seed).not.toBeNull();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(key0(w).seed).not.toBeNull();
    net.now += 301;
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(key0(w).seed).toBeNull();
    void storage;
  });
});
