import { describe, expect, it } from "vitest";
import { getAddress, type Address, type Hex } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

const LIMIT = 5_000_000n;

async function setup() {
  const net = new FakeNet();
  const storage = new MemoryStorage();
  const progress: number[] = [];
  const w = newWallet(storage, net, { onKdfProgress: (p) => progress.push(p) });
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { dailyLimitWei: LIMIT });
  return { net, storage, w, a, progress };
}

describe("read-only account status, labels and KDF progress", () => {
  it("reports the daily limit before and after deployment and what is left today", async () => {
    const { net, w, a } = await setup();
    const before = await w.getAccountStatus(a.id);
    expect(before).toMatchObject({ deployed: false, dailyLimitWei: LIMIT, remainingTodayWei: LIMIT, keyHeld: true, epoch: 0 });
    expect(before.rotation.phase).toBe("not-proposed");
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1_000_000n });
    const after = await w.getAccountStatus(a.id);
    expect(after).toMatchObject({ deployed: true, dailyLimitWei: LIMIT, remainingTodayWei: LIMIT - 1_000_000n });
    expect(net.accounts.has(getAddress(a.address))).toBe(true);
  });

  it("tells its own proposed and ready rotation apart from a foreign one, without generating keys or staling the backup", async () => {
    const { net, w, a } = await setup();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    await w.exportBackup(PASS2);
    const acct = net.accounts.get(getAddress(a.address) as Address)!;
    acct.pending = { I: ("0x" + "11".repeat(16)) as Hex, root: ("0x" + "22".repeat(32)) as Hex, executeAfter: net.now + 3600 };
    const foreign = await w.getAccountStatus(a.id);
    expect(foreign.rotation).toMatchObject({ phase: "foreign-pending", executeAfter: net.now + 3600 });
    expect((await w.getLeafStatus(a.id)).backupStale).toBe(false);
    expect(w.listAccounts()[0].pendingRotation).toBe(false);
    await w.cancelRotation(a.id);
    expect((await w.getAccountStatus(a.id)).rotation.phase).toBe("not-proposed");

    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    const r = await w.executeRotation(a.id);
    expect(r.phase).toBe("proposed");
    expect((await w.getAccountStatus(a.id)).rotation.phase).toBe("proposed");
    net.now = r.executeAfter! + 1;
    expect((await w.getAccountStatus(a.id)).rotation.phase).toBe("ready");
    expect((await w.executeRotation(a.id)).phase).toBe("finalized");
    const done = await w.getAccountStatus(a.id);
    expect(done).toMatchObject({ epoch: 1, keyHeld: true });
    expect(done.rotation.phase).toBe("not-proposed");
  }, 60_000);

  it("flags a chain key the wallet does not hold", async () => {
    const { net, w, a } = await setup();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    net.accounts.get(getAddress(a.address) as Address)!.root = ("0x" + "33".repeat(32)) as Hex;
    expect((await w.getAccountStatus(a.id)).keyHeld).toBe(false);
  });

  it("renames inside the encrypted vault; the label survives unlock and backup restore", async () => {
    const { net, storage, w, a } = await setup();
    await w.renameAccount(a.id, "  Savings  ");
    expect(w.listAccounts()[0].label).toBe("Savings");
    expect([...storage.data.values()].join("")).not.toContain("Savings");
    const blob = await w.exportBackup(PASS2);
    w.lock();
    const again = newWallet(storage, net);
    await again.unlock(PASS);
    expect(again.listAccounts()[0].label).toBe("Savings");
    const other = newWallet(new MemoryStorage(), net);
    await other.importBackup(blob, PASS2);
    expect(other.listAccounts()[0].label).toBe("Savings");
    await expect(again.renameAccount(a.id, "")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(again.renameAccount("nope", "x")).rejects.toMatchObject({ code: "NOT_FOUND" });
  }, 60_000);

  it("reports Argon2id progress up to 1 for create and unlock", async () => {
    const { storage, net, progress } = await setup();
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toBe(1);
    const seen: number[] = [];
    const w2 = newWallet(storage, net, { onKdfProgress: (p) => seen.push(p) });
    await w2.unlock(PASS);
    expect(seen.at(-1)).toBe(1);
    expect(seen.every((p, i) => i === 0 || p >= seen[i - 1])).toBe(true);
  });
});
