import { describe, expect, it } from "vitest";
import { MockWalletCore } from "./mockCore";
import type { StorageAdapter } from "./types";

const memory = (): StorageAdapter & { dump(): string } => {
  const m = new Map<string, unknown>();
  return {
    async get<T>(k: string) { return m.get(k) as T | undefined; },
    async set(k: string, v: unknown) { m.set(k, JSON.parse(JSON.stringify(v))); },
    async remove(k: string) { m.delete(k); },
    dump: () => JSON.stringify([...m.entries()]),
  };
};
const PASS = "violet-Harbor-58-glacier-Mint";

describe("mock wallet core", () => {
  it("creates, locks, unlocks and rejects a wrong passphrase", async () => {
    const s = memory();
    const core = new MockWalletCore(s);
    await core.createVault(PASS);
    const [acct] = await core.listAccounts();
    const address = await core.getAddress(acct!.id);
    expect(s.dump()).not.toContain(address.slice(2).toLowerCase());
    core.lock();
    expect(core.isLocked()).toBe(true);
    await expect(core.unlock("wrong-passphrase-123")).rejects.toMatchObject({ code: "BAD_PASSPHRASE" });
    await core.unlock(PASS);
    expect(await core.getAddress(acct!.id)).toBe(address);
  });

  it("never reuses a leaf and persists the counter", async () => {
    const s = memory();
    const core = new MockWalletCore(s);
    await core.createVault(PASS);
    const [acct] = await core.listAccounts();
    const p = { accountId: acct!.id, to: "0xF5965748F828CA5813a5296F70568310cB04702e" as const, valueWei: 1n, data: "0x" as const };
    const r1 = await core.buildAndSend(p);
    const r2 = await core.buildAndSend(p);
    expect([r1.leaf, r2.leaf]).toEqual([0, 1]);
    const again = new MockWalletCore(s);
    await again.unlock(PASS);
    expect((await again.getLeafStatus(acct!.id)).used).toBe(2);
  });

  it("round-trips an encrypted backup", async () => {
    const core = new MockWalletCore(memory());
    await core.createVault(PASS);
    await core.createAccount("Savings");
    const blob = await core.exportBackup("another-Strong-pass-91");
    expect(blob).not.toContain("Savings");
    const restored = new MockWalletCore(memory());
    await expect(restored.importBackup(blob, "nope-nope-nope-1")).rejects.toMatchObject({ code: "BAD_BACKUP" });
    await restored.importBackup(blob, "another-Strong-pass-91");
    expect((await restored.listAccounts()).map((a) => a.label)).toEqual(["Account 1", "Savings"]);
  });
});
