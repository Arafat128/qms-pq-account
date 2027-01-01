import { describe, expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { ACCOUNT_ABI } from "../src/userop.ts";
import { CANCEL_ONLY_LEAVES_START, NORMAL_LEAVES, TOTAL_LEAVES, WARN_AT } from "../src/constants.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";
// R5 review: proposals walk free propose leaves in a per-install order, like cancels.
const expectProposeLeaf = (q: number) => { expect(q).toBeGreaterThanOrEqual(NORMAL_LEAVES); expect(q).toBeLessThan(CANCEL_ONLY_LEAVES_START); };

let ctr = 1n;
const v = () => ctr++;
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };
const rootOf = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active").root.slice(2);

async function nearlyFull(used: number) {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { dailyLimitWei: 10n ** 17n });
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  await (w as any).s.leaves.fastForward(rootOf(w, a.id), 0, used);
  return { net, storage, w, a };
}

describe("PQAccountV2 delayed rotation", () => {
  it("warns at 90%, stops ordinary sends at 1008, and proposes -> waits -> finalizes with the new key", async () => {
    const { net, w, a } = await nearlyFull(WARN_AT - 1);
    expect((await w.getLeafStatus(a.id)).warn).toBe(false);
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(r.warning).toMatch(/rotation/);
    expect(await w.getLeafStatus(a.id)).toMatchObject({ used: WARN_AT, total: TOTAL_LEAVES, warn: true, pendingRotation: true, backupStale: true, remaining: NORMAL_LEAVES - WARN_AT });
    await (w as any).s.leaves.fastForward(rootOf(w, a.id), 0, NORMAL_LEAVES);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("KEYS_EXHAUSTED");
    expect(await code(w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("KEYS_EXHAUSTED");
    expect(await w.getLeafStatus(a.id)).toMatchObject({ mustRotate: true, remaining: 0 });
    expect(await code(w.executeRotation(a.id))).toBe("BACKUP_REQUIRED");
    await w.exportBackup(PASS2);
    const plan = await w.planRotation(a.id);
    expect(plan).toMatchObject({ phase: "not-proposed", recommended: true, remaining: 0 });

    const prop = await w.executeRotation(a.id);
    expect(prop.phase).toBe("proposed");
    expect(prop.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expectProposeLeaf(prop.send!.leaf);
    expect(prop.executeAfter).toBe(net.now + 172800);
    expect((await w.planRotation(a.id)).phase).toBe("proposed");
    expect((await w.executeRotation(a.id)).phase).toBe("waiting");

    net.now += 172800;
    expect((await w.planRotation(a.id)).phase).toBe("ready");
    const fin = await w.executeRotation(a.id);
    expect(fin).toMatchObject({ phase: "finalized", newEpoch: 1, newRoot: plan.newRoot });
    expect(fin.send).toMatchObject({ leaf: 0, epoch: 1, status: "included" });
    expect(await w.getLeafStatus(a.id)).toMatchObject({ used: 1, epoch: 1, pendingRotation: false, backupStale: false });
    const next = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(next).toMatchObject({ leaf: 1, epoch: 1, status: "included" });
    expect([...net.accounts.values()][0]).toMatchObject({ epoch: 1n, root: plan.newRoot });
    expect(net.reuse).toEqual([]);
  });

  it("detects and cancels a rotation to a foreign key (reserved leaves still work), then proposes its own", async () => {
    const { net, w, a } = await nearlyFull(NORMAL_LEAVES);
    await w.exportBackup(PASS2);
    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    const acct = [...net.accounts.values()][0];
    acct.pending = { I: ("0x" + "11".repeat(16)) as any, root: ("0x" + "22".repeat(32)) as any, executeAfter: net.now + 3600 };
    const plan = await w.planRotation(a.id);
    expect(plan).toMatchObject({ phase: "foreign-pending", recommended: true });
    expect(plan.summary).toMatch(/cancel/i);
    expect(await code(w.executeRotation(a.id))).toBe("ROTATION_PENDING_FOREIGN");
    // B-08: with no ordinary leaves left the cancel takes a cancel-only leaf, so all 8 propose leaves stay available.
    const c = await w.cancelRotation(a.id);
    expect(c.status).toBe("included");
    expect(c.leaf).toBeGreaterThanOrEqual(CANCEL_ONLY_LEAVES_START); // R5-1: per-install cancel-only order
    expect(acct.pending).toBeNull();
    const p = await w.executeRotation(a.id);
    expect(p.phase).toBe("proposed");
    expect(p.send!.leaf).toBeGreaterThanOrEqual(NORMAL_LEAVES);
    expect(p.send!.leaf).toBeLessThan(CANCEL_ONLY_LEAVES_START);
    expect(acct.pending!.root).toBe(plan.newRoot);
    expect(net.reuse).toEqual([]);
  });

  it("has no emergency rotation: a stale emergency request is refused and sends nothing (QMS-01)", async () => {
    const { net, w, a } = await nearlyFull(950);
    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    const acct = [...net.accounts.values()][0];
    acct.leavesUsed = 950;
    const before = net.sent.length;
    expect(await code(w.executeRotation(a.id, { emergency: true } as any))).toBe("INVALID_INPUT");
    expect(await code(w.executeRotation(a.id, { emergency: false } as any))).toBe("INVALID_INPUT");
    expect(net.sent.length).toBe(before);
    expect(acct).toMatchObject({ epoch: 0n, pending: null });
    expect("emergencyAvailable" in (await w.planRotation(a.id))).toBe(false);
    expect(ACCOUNT_ABI.some((e: any) => e.name === "rotateKeyEmergency")).toBe(false);
    // The delayed path still works from the reserved leaves.
    expect((await w.executeRotation(a.id)).phase).toBe("proposed");
    expect(net.reuse).toEqual([]);
  });

  it("planRotation is idempotent and the pending key survives lock/unlock", async () => {
    const { storage, net, w, a } = await nearlyFull(10);
    const p1 = await w.planRotation(a.id);
    const p2 = await w.planRotation(a.id);
    expect(p2.newRoot).toBe(p1.newRoot);
    expect(p1).toMatchObject({ currentEpoch: 0, nextEpoch: 1, used: 10, total: 1024, remaining: NORMAL_LEAVES - 10, warn: false, recommended: false, phase: "not-proposed" });
    expect(p1.summary).toMatch(/10 of 1024/);
    w.lock();
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    expect((await w2.planRotation(a.id)).newRoot).toBe(p1.newRoot);
  });

  it("a finalize that landed before a crash is adopted on the next use (old seed wiped)", async () => {
    const { storage, net, w, a } = await nearlyFull(5);
    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    await w.executeRotation(a.id);
    net.now += 172800;
    const realReceipt = net.receipt.bind(net);
    net.receipt = async () => null;
    expect((await w.executeRotation(a.id)).send!.status).toBe("pending");
    net.receipt = realReceipt;
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    expect(w2.listAccounts()[0].epoch).toBe(0);
    const s = await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(s).toMatchObject({ epoch: 1, leaf: 1 });
    // C-03: the old key is retired at once, but its seed is kept until the new key is confirmed (see c03-retire.test.ts).
    expect((w2 as any).s.data.accounts[0].keys.find((k: any) => k.epoch === 0)).toMatchObject({ status: "retired" });
    expect((w2 as any).s.data.accounts[0].keys.find((k: any) => k.epoch === 0).seed).not.toBeNull();
    expect(w2.listAccounts()[0].epoch).toBe(1);
    expect(net.reuse).toEqual([]);
  });

  it("refuses to sign when the chain key matches none of the wallet's keys", async () => {
    const { net, w, a } = await nearlyFull(2);
    const acct = [...net.accounts.values()][0];
    acct.root = ("0x" + "77".repeat(32)) as any; acct.epoch = 1n;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("KEY_MISMATCH");
  });
});

describe("PQAccountV2 policy pre-checks", () => {
  it("dailyLimit is part of the counterfactual address and deploys with the account", async () => {
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    const a = await w.createAccount("A", { dailyLimitWei: 12345n });
    const d = await w.createAccount("B");
    expect(a.dailyLimitWei).toBe(12345n);
    expect(d.dailyLimitWei).toBe(10n * 10n ** 18n);
    expect(await code(w.createAccount("C", { dailyLimitWei: -1n }))).toBe("INVALID_INPUT");
    const dep = w.deploymentCall(a.id);
    expect(dep.address).toBe(a.address);
    expect(dep.to).toBe("0xc0e3F6e65979466694C74e10A09019a3279ded21");
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(net.accounts.get(a.address)!.dailyLimit).toBe(12345n);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 12345n }))).toBe("DAILY_LIMIT");
  });

  it("daily limit is checked before signing; gas cap matches the contract's rule", async () => {
    const { net, w, a } = await nearlyFull(3);
    const before = net.sent.length;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 10n ** 17n }))).toBe("DAILY_LIMIT");
    expect(net.sent.length).toBe(before);
    expect((await w.getLeafStatus(a.id)).used).toBe(3);
    net.maxFee = 10n ** 16n / 400_000n;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("GAS_CAP");
    [...net.accounts.values()][0].gasCapWei = 10n ** 15n;
    net.maxFee = 10n ** 15n / 400_000n;
    expect(await code(w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("GAS_CAP");
    net.maxFee = 1_000_000_000n;
    const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(q.verificationGasLimit).toBe(320_000n);
    expect(await code(w.buildAndSend({ accountId: a.id, to: "0x0000000071727De22E5E9d8BAf0edAc6f37da032", valueWei: 0n }))).toBe("INVALID_INPUT");
  });
});
