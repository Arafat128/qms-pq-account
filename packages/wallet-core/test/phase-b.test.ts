import { afterEach, describe, expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { PQ_ACCOUNT_FACTORY } from "../src/constants.ts";
import { PQ_ACCOUNT_CREATION_CODE, PQ_ACCOUNT_CREATION_CODE_HASH } from "../src/deployment.ts";
import { PQ_ACCOUNT_V24_CREATION_CODE, PQ_ACCOUNT_V24_CREATION_CODE_HASH } from "../src/generated/pqaccount-v24-creation-code.ts";
import { factoryByAddress, newestDeployedFactory, pinFactoryAddress, registerFactoryForTests, resetFactoryRegistryForTests } from "../src/factories.ts";
import { BUILTIN_TOKENS } from "../src/migration.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, newWallet } from "./helpers/util.ts";
import { getAddress, keccak256 } from "viem";

const V24_FACTORY = "0x00000000000000000000000000000000000000f4" as const;

afterEach(() => resetFactoryRegistryForTests());

function pinV24() {
  pinFactoryAddress("2.4", V24_FACTORY);
}

describe("C-02 factory registry", () => {
  it("pins v2.2 creation code and keeps v2.4 creation code distinct", () => {
    expect(keccak256(PQ_ACCOUNT_CREATION_CODE)).toBe(PQ_ACCOUNT_CREATION_CODE_HASH);
    expect(keccak256(PQ_ACCOUNT_V24_CREATION_CODE)).toBe(PQ_ACCOUNT_V24_CREATION_CODE_HASH);
    expect(PQ_ACCOUNT_V24_CREATION_CODE_HASH).not.toBe(PQ_ACCOUNT_CREATION_CODE_HASH);
    expect(factoryByAddress(PQ_ACCOUNT_FACTORY)?.version).toBe("2.2");
    expect(newestDeployedFactory().version).toBe("2.4");
    expect(newestDeployedFactory().address).toBe(getAddress("0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0a"));
  });

  it("opens a v2.2 vault and backup after a newer factory is registered", async () => {
    const net = new FakeNet();
    const storage = new MemoryStorage();
    const w = newWallet(storage, net);
    await w.createVault(PASS);
    const a = await w.createAccount("Main", { factoryVersion: "2.2" });
    expect(a.address).toBeTruthy();
    const blob = await w.exportBackup(PASS2);
    w.lock();

    registerFactoryForTests({
      id: "v2_4",
      version: "2.4",
      address: V24_FACTORY,
      creationCode: PQ_ACCOUNT_V24_CREATION_CODE,
      creationCodeHash: PQ_ACCOUNT_V24_CREATION_CODE_HASH,
    });
    expect(newestDeployedFactory().address).toBe(getAddress(V24_FACTORY));

    const opened = newWallet(storage, net);
    await opened.unlock(PASS);
    expect(opened.listAccounts()[0]?.address).toBe(a.address);
    expect(opened.getAddress(opened.listAccounts()[0]!.id)).toBe(a.address);

    const restored = newWallet(new MemoryStorage(), net);
    const res = await restored.importBackup(blob, PASS2);
    expect(res.imported[0]?.address).toBe(a.address);
  });
});

describe("v2.4 account creation", () => {
  it("creates an account on the pinned v2.4 factory", async () => {
    pinV24();
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    const a = await w.createAccount("Next", { factoryVersion: "2.4" });
    const sent = await w.buildAndSend({ accountId: a.id, to: "0x00000000000000000000000000000000000000aa", valueWei: 1n });
    expect(sent.status).toBe("included");
    expect(sent.deployedAccount).toBe(true);
    expect((await net.accountState(a.address)).deployed).toBe(true);
    expect(net.accounts.get(a.address)?.version).toBe("2.4");
    expect(net.reuse).toEqual([]);
  });
});

describe("C-09 and C-12", () => {
  it("tells the user a failed v2.4 finalize blocks retries", async () => {
    pinV24();
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    const a = await w.createAccount("Rot", { factoryVersion: "2.4" });
    await w.buildAndSend({ accountId: a.id, to: "0x00000000000000000000000000000000000000aa", valueWei: 1n });
    await w.exportBackup(PASS2);
    await w.executeRotation(a.id, { allowStaleBackup: true });
    net.now += 172800;
    net.failNextFinalizeExecution = true;
    const fin = await w.executeRotation(a.id, { allowStaleBackup: true });
    expect(fin.phase).toBe("finalize-failed");
    expect(fin.message).toMatch(/cannot be retried/);
    expect(fin.message).toMatch(/Cancel it, then propose again/);
    await expect(w.executeRotation(a.id, { allowStaleBackup: true })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("v2.2 to v2.4 migration", () => {
  async function ready() {
    pinV24();
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    const a = await w.createAccount("Main", { factoryVersion: "2.2", dailyLimitWei: 10n ** 19n });
    await w.buildAndSend({ accountId: a.id, to: "0x00000000000000000000000000000000000000aa", valueWei: 1n });
    net.setBalance(a.address, 10n ** 18n);
    net.setToken(a.address, BUILTIN_TOKENS[0]!.address, 5n * 10n ** 18n);
    net.setToken(a.address, BUILTIN_TOKENS[1]!.address, 2_000_000n);
    return { net, w, a };
  }

  it("does not create or move funds without confirmation", async () => {
    const { w, a, net } = await ready();
    await expect(w.startMigration(a.id)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(w.listAccounts()).toHaveLength(1);
    const started = await w.startMigration(a.id, { confirm: true });
    expect(started.toId).toBeTruthy();
    expect(net.accounts.has(started.toAddress!)).toBe(false);
    net.setBalance(started.toAddress!, 0n);
    await expect(w.migrateStep(a.id, "seed")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(w.migrateStep(a.id, "deploy")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(net.reuse).toEqual([]);
  });

  it("moves QMS and built-in tokens with a signature on each step", async () => {
    const { w, a, net } = await ready();
    const started = await w.startMigration(a.id, { confirm: true });
    net.setBalance(started.toAddress!, 0n);
    await w.migrateStep(a.id, "seed", { confirm: true });
    await w.migrateStep(a.id, "deploy", { confirm: true });
    await w.migrateStep(a.id, "token:WQMS", { confirm: true });
    await w.migrateStep(a.id, "token:USDC", { confirm: true });
    const done = await w.migrateStep(a.id, "native", { confirm: true });
    expect(done.status).toBe("done");
    expect(await net.tokenBalance(started.toAddress!, BUILTIN_TOKENS[0]!.address)).toBe(5n * 10n ** 18n);
    expect(await net.tokenBalance(started.toAddress!, BUILTIN_TOKENS[1]!.address)).toBe(2_000_000n);
    expect((await net.accountFunds(started.toAddress!)).balance).toBeGreaterThan(0n);
    expect(net.reuse).toEqual([]);
  });

  it("keeps a partial or failed move resumable and never reuses a leaf", async () => {
    const { w, a, net } = await ready();
    const started = await w.startMigration(a.id, { confirm: true });
    net.setBalance(started.toAddress!, 0n);
    await w.migrateStep(a.id, "seed", { confirm: true });
    await w.migrateStep(a.id, "deploy", { confirm: true });
    await w.migrateStep(a.id, "token:WQMS", { confirm: true });
    const fromNew = await w.planMigration(started.toId!);
    expect(fromNew.fromId).toBe(a.id);
    expect(fromNew.remaining.map((x) => x.id)).toContain("token:USDC");
    net.failNextExecute = true;
    await expect(w.migrateStep(a.id, "token:USDC", { confirm: true })).rejects.toBeTruthy();
    const mid = await w.planMigration(a.id);
    expect(mid.status).toBe("failed");
    expect(mid.remaining.map((x) => x.id)).toContain("token:USDC");
    expect(mid.remaining.map((x) => x.id)).not.toContain("token:WQMS");
    const resumed = await w.migrateStep(a.id, "token:USDC", { confirm: true });
    expect(resumed.remaining.map((x) => x.id)).not.toContain("token:USDC");
    await w.migrateStep(a.id, "native", { confirm: true });
    expect((await w.planMigration(a.id)).status).toBe("done");
    expect(net.reuse).toEqual([]);
  });
});
