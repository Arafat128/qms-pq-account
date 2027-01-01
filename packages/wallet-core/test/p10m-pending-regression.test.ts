// P10M-02: retrying a migration step whose signed op is still pending must not sign a second op.
import { afterEach, expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { pinFactoryAddress, resetFactoryRegistryForTests } from "../src/factories.ts";
import { BUILTIN_TOKENS } from "../src/migration.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, newWallet } from "./helpers/util.ts";

const V24_FACTORY = "0x00000000000000000000000000000000000000f4" as const;
afterEach(() => resetFactoryRegistryForTests());

it("retry of a pending token move signs no new leaf", async () => {
  pinFactoryAddress("2.4", V24_FACTORY);
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net, { receiptTimeoutMs: 30 });
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { factoryVersion: "2.2", dailyLimitWei: 10n ** 19n });
  await w.buildAndSend({ accountId: a.id, to: "0x00000000000000000000000000000000000000aa", valueWei: 1n });
  net.setBalance(a.address, 10n ** 18n);
  net.setToken(a.address, BUILTIN_TOKENS[0]!.address, 5n * 10n ** 18n);
  const st = await w.startMigration(a.id, { confirm: true });
  net.setBalance(st.toAddress!, 0n);
  await w.migrateStep(a.id, "seed", { confirm: true });
  await w.migrateStep(a.id, "deploy", { confirm: true });
  const held: any[] = [];
  net.send = async (op: any) => { held.push(op); return "0x" + "00".repeat(32); };
  await w.migrateStep(a.id, "token:WQMS", { confirm: true }).catch(() => undefined);
  expect(held.length).toBe(1);
  await w.migrateStep(a.id, "token:WQMS", { confirm: true }).catch(() => undefined);
  const leaves = new Set(held.map((o) => Number((o.nonce >> 64n) & 0xffffffffn)));
  expect(leaves.size).toBe(1);
});
