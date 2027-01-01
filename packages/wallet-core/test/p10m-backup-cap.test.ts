// P10M-01 cost cap, P10M-03 backup restore, zero factory pin, and destination code check.
import { afterEach, expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { pinFactoryAddress, resetFactoryRegistryForTests } from "../src/factories.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, newWallet } from "./helpers/util.ts";

const V24_FACTORY = "0x00000000000000000000000000000000000000f4" as const;
afterEach(() => resetFactoryRegistryForTests());

it("pinFactoryAddress rejects the zero address", () => {
  expect(() => pinFactoryAddress("2.4", "0x0000000000000000000000000000000000000000")).toThrow(/zero address/);
});

it("a v2.4 deploy at 2 gwei is signed, and a fee above the deploy cap is refused before any leaf is used", async () => {
  pinFactoryAddress("2.4", V24_FACTORY);
  const net = new FakeNet();
  net.maxFee = 2_000_000_000n;
  const w = newWallet(new MemoryStorage(), net);
  await w.createVault(PASS);
  const a = await w.createAccount("Fresh", { factoryVersion: "2.4" });
  net.setBalance(a.address, 10n ** 18n);
  const sent = await w.buildAndSend({ accountId: a.id, to: "0x00000000000000000000000000000000000000aa", valueWei: 1n });
  expect(sent.status).toBe("included");
  expect(sent.deployedAccount).toBe(true);

  const net2 = new FakeNet();
  net2.maxFee = 10_000_000_000n;
  const w2 = newWallet(new MemoryStorage(), net2);
  await w2.createVault(PASS);
  const b = await w2.createAccount("Fresh", { factoryVersion: "2.4" });
  net2.setBalance(b.address, 10n ** 18n);
  const root = (w2 as any).s.data.accounts[0].keys.find((k: any) => k.status === "active").root.slice(2);
  const before = Object.keys(((await (w2 as any).s.leaves.load(root)).state?.signed) ?? {}).length;
  await expect(w2.buildAndSend({ accountId: b.id, to: "0x00000000000000000000000000000000000000aa", valueWei: 1n }))
    .rejects.toMatchObject({ code: "GAS_CAP", message: expect.stringMatching(/deploy gas cost cap.*Nothing was signed/) });
  const after = Object.keys(((await (w2 as any).s.leaves.load(root)).state?.signed) ?? {}).length;
  expect(after).toBe(before);
  expect(net2.sent).toHaveLength(0);
});

it("backup restore keeps the migration and start reuses the existing v2.4 account", async () => {
  pinFactoryAddress("2.4", V24_FACTORY);
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { factoryVersion: "2.2", dailyLimitWei: 10n ** 19n });
  await w.buildAndSend({ accountId: a.id, to: "0x00000000000000000000000000000000000000aa", valueWei: 1n });
  net.setBalance(a.address, 10n ** 18n);
  const started = await w.startMigration(a.id, { confirm: true });
  net.setBalance(started.toAddress!, 0n);
  await w.migrateStep(a.id, "seed", { confirm: true });
  await w.migrateStep(a.id, "deploy", { confirm: true });
  const blob = await w.exportBackup(PASS2);

  const restored = newWallet(new MemoryStorage(), net);
  await restored.importBackup(blob, PASS2);
  const plan = await restored.planMigration(restored.listAccounts().find((x) => x.address === a.address)!.id);
  expect(plan.toAddress).toBe(started.toAddress);
  expect(plan.status).not.toBe("idle");
  const again = await restored.startMigration(plan.fromId, { confirm: true });
  expect(again.toAddress).toBe(started.toAddress);
  expect(restored.listAccounts().filter((x) => x.address !== a.address)).toHaveLength(1);
});

it("startMigration reuses an existing v2.4 account when the migration record is missing", async () => {
  pinFactoryAddress("2.4", V24_FACTORY);
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { factoryVersion: "2.2", dailyLimitWei: 10n ** 19n });
  const created = await w.createAccount("Main v2.4", { factoryVersion: "2.4", dailyLimitWei: 10n ** 19n });
  const started = await w.startMigration(a.id, { confirm: true });
  expect(started.toId).toBe(created.id);
  expect(started.toAddress).toBe(created.address);
  expect(w.listAccounts()).toHaveLength(2);
});

it("refuses to move tokens when the v2.4 destination has no code", async () => {
  pinFactoryAddress("2.4", V24_FACTORY);
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { factoryVersion: "2.2", dailyLimitWei: 10n ** 19n });
  await w.buildAndSend({ accountId: a.id, to: "0x00000000000000000000000000000000000000aa", valueWei: 1n });
  net.setBalance(a.address, 10n ** 18n);
  const started = await w.startMigration(a.id, { confirm: true });
  net.setBalance(started.toAddress!, 0n);
  await w.migrateStep(a.id, "seed", { confirm: true });
  await w.migrateStep(a.id, "deploy", { confirm: true });
  net.accounts.delete(started.toAddress!);
  await expect(w.migrateStep(a.id, "native", { confirm: true })).rejects.toMatchObject({ message: expect.stringMatching(/no account code/) });
});
