// P10M-01: a v2.4 deployment must be signed with enough verification gas for the larger v2.4 bytecode.
import { afterEach, expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { pinFactoryAddress, resetFactoryRegistryForTests } from "../src/factories.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, newWallet } from "./helpers/util.ts";

// forge test_v24DeployGasExceedsWalletFloor4500000 after the P10C bytecode change: handleOps used 4,960,965 gas and reverted at 4,500,000.
const V24_DEPLOY_MEASURED = 4_960_965n;
const V24_FACTORY = "0x00000000000000000000000000000000000000f4" as const;
afterEach(() => resetFactoryRegistryForTests());

it("migration deploy step signs v2.4 deployment above the measured deploy gas", async () => {
  pinFactoryAddress("2.4", V24_FACTORY);
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { factoryVersion: "2.2", dailyLimitWei: 10n ** 19n });
  await w.buildAndSend({ accountId: a.id, to: "0x00000000000000000000000000000000000000aa", valueWei: 1n });
  net.setBalance(a.address, 10n ** 18n);
  const st = await w.startMigration(a.id, { confirm: true });
  net.setBalance(st.toAddress!, 0n);
  await w.migrateStep(a.id, "seed", { confirm: true });
  await w.migrateStep(a.id, "deploy", { confirm: true }).catch(() => undefined);
  const op = net.sent.at(-1)!;
  expect(op.factory?.toLowerCase()).toBe(V24_FACTORY);
  expect(op.verificationGasLimit).toBeGreaterThan(V24_DEPLOY_MEASURED);
});

it("a new v2.4 account's first send signs deployment above the measured deploy gas", async () => {
  pinFactoryAddress("2.4", V24_FACTORY);
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net);
  await w.createVault(PASS);
  const b = await w.createAccount("Fresh", { factoryVersion: "2.4" });
  net.setBalance(b.address, 10n ** 18n);
  await w.buildAndSend({ accountId: b.id, to: "0x00000000000000000000000000000000000000aa", valueWei: 1n }).catch(() => undefined);
  expect(net.sent.at(-1)!.verificationGasLimit).toBeGreaterThan(V24_DEPLOY_MEASURED);
});
