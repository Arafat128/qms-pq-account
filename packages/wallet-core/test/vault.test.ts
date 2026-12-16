import { describe, expect, it } from "vitest";
import { MemoryStorage, STORAGE_KEYS } from "../src/storage.ts";
import { WalletCore } from "../src/wallet.ts";
import { WalletError } from "../src/errors.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, newWallet } from "./helpers/util.ts";

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as WalletError).code ?? String(e); } };

describe("encrypted vault", () => {
  it("round-trips accounts across lock/unlock and new instances; secrets never stored in clear", async () => {
    const storage = new MemoryStorage(), net = new FakeNet();
    const w = newWallet(storage, net);
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    const b = await w.createAccount("Savings");
    expect(w.listAccounts().map((x) => x.label)).toEqual(["Main", "Savings"]);
    const seeds = (w as any).s.data.accounts.map((x: any) => Buffer.from(x.keys[0].seed).toString("hex"));
    const raw = await storage.get(STORAGE_KEYS.vault);
    for (const sd of seeds) expect(raw).not.toContain(sd);
    expect(raw).not.toContain("Savings");
    for (const sd of seeds) expect(raw).not.toContain(Buffer.from(sd, "hex").toString("base64").slice(0, 20));
    w.lock();
    expect(w.isLocked()).toBe(true);
    expect(() => w.listAccounts()).toThrow(WalletError);
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    expect(w2.listAccounts()).toEqual([a, b]);
    expect(w2.getAddress(a.id)).toBe(a.address);
    const seeds2 = (w2 as any).s.data.accounts.map((x: any) => Buffer.from(x.keys[0].seed).toString("hex"));
    expect(seeds2).toEqual(seeds);
  });

  it("wrong passphrase fails and leaves the wallet locked", async () => {
    const storage = new MemoryStorage();
    const w = newWallet(storage, new FakeNet());
    await w.createVault(PASS);
    w.lock();
    expect(await code(w.unlock(PASS + "x"))).toBe("BAD_PASSPHRASE");
    expect(await code(w.unlock("orbit-lantern-47-quiet-harbor"))).toBe("BAD_PASSPHRASE");
    expect(w.isLocked()).toBe(true);
  });

  it("detects tampering with ciphertext, nonce, salt, wrapped key, metadata and KDF parameters", async () => {
    const storage = new MemoryStorage();
    const w = newWallet(storage, new FakeNet());
    await w.createVault(PASS);
    await w.createAccount("A");
    w.lock();
    const orig = (await storage.get(STORAGE_KEYS.vault))!;
    const flipB64 = (s: string, i = 5) => { const b = Buffer.from(s, "base64"); b[i % b.length] ^= 1; return b.toString("base64"); };
    const cases: [string, (e: any) => void, string][] = [
      ["data.ct", (e) => { e.data.ct = flipB64(e.data.ct); }, "BAD_PASSPHRASE"],
      ["data.iv", (e) => { e.data.iv = flipB64(e.data.iv); }, "BAD_PASSPHRASE"],
      ["data.salt", (e) => { e.data.salt = flipB64(e.data.salt); }, "BAD_PASSPHRASE"],
      ["wrap.ct", (e) => { e.wrap.ct = flipB64(e.wrap.ct); }, "BAD_PASSPHRASE"],
      ["kdf.salt", (e) => { e.kdf.salt = flipB64(e.kdf.salt); }, "BAD_PASSPHRASE"],
      ["meta.writeCounter", (e) => { e.meta.writeCounter += 1; }, "BAD_PASSPHRASE"],
      ["meta.updatedAt", (e) => { e.meta.updatedAt = "2020-01-01T00:00:00.000Z"; }, "BAD_PASSPHRASE"],
      ["kdf.t raised", (e) => { e.kdf.t = 4; }, "BAD_PASSPHRASE"],
      ["kdf.m downgraded", (e) => { e.kdf.m = 1024; }, "CORRUPTED"],
      ["kdf.t downgraded", (e) => { e.kdf.t = 1; }, "CORRUPTED"],
      ["unknown field", (e) => { e.extra = 1; }, "CORRUPTED"],
      ["format swapped", (e) => { e.format = "qms-pq-backup"; }, "CORRUPTED"],
      ["truncated ct", (e) => { e.data.ct = Buffer.from(e.data.ct, "base64").subarray(0, 10).toString("base64"); }, "CORRUPTED"],
    ];
    for (const [name, mut, want] of cases) {
      const e = JSON.parse(orig); mut(e);
      await storage.set(STORAGE_KEYS.vault, JSON.stringify(e));
      const w2 = newWallet(storage, new FakeNet());
      expect(await code(w2.unlock(PASS)), name).toBe(want);
      expect(w2.isLocked(), name).toBe(true);
    }
    await storage.set(STORAGE_KEYS.vault, orig);
    const w3 = newWallet(storage, new FakeNet());
    await w3.unlock(PASS);
    expect(w3.listAccounts().length).toBe(1);
  });

  it("every write uses a fresh data salt and nonce; createVault never overwrites", async () => {
    const storage = new MemoryStorage();
    const w = newWallet(storage, new FakeNet());
    await w.createVault(PASS);
    const e1 = JSON.parse((await storage.get(STORAGE_KEYS.vault))!);
    await w.createAccount("A");
    const e2 = JSON.parse((await storage.get(STORAGE_KEYS.vault))!);
    expect(e2.data.salt).not.toBe(e1.data.salt);
    expect(e2.data.iv).not.toBe(e1.data.iv);
    expect(e2.meta.writeCounter).toBe(e1.meta.writeCounter + 1);
    expect(e2.kdf).toEqual(e1.kdf);
    expect(e1.kdf.m).toBeGreaterThanOrEqual(65536);
    expect(e1.kdf.t).toBeGreaterThanOrEqual(3);
    expect(await code(newWallet(storage, new FakeNet()).createVault(PASS))).toBe("VAULT_EXISTS");
    const fresh = newWallet(new MemoryStorage(), new FakeNet());
    expect(await code(fresh.createVault("weakpass"))).toBe("WEAK_PASSPHRASE");
    expect(() => new WalletCore({ storage, kdf: { m: 1024, t: 1, p: 1 } })).toThrow(WalletError);
    expect(() => new WalletCore({ storage, chainId: 1 })).toThrow(WalletError);
  });

  it("lock wipes seeds, the data key and cached trees in place", async () => {
    const w = newWallet(new MemoryStorage(), new FakeNet());
    await w.createVault(PASS);
    await w.createAccount("A");
    const s = (w as any).s;
    const seed: Uint8Array = s.data.accounts[0].keys[0].seed;
    const dek: Uint8Array = s.dek, mac: Uint8Array = s.macKey;
    const tree: Uint8Array = [...s.trees.values()][0].nodes;
    expect(seed.some((x) => x !== 0)).toBe(true);
    w.lock();
    for (const b of [seed, dek, mac, tree]) expect(b.every((x) => x === 0)).toBe(true);
    expect(await code(w.createAccount("B"))).toBe("LOCKED");
    expect(await code(w.buildAndSend({ accountId: "x", to: "0x00000000000000000000000000000000000000aa", valueWei: 0n }))).toBe("LOCKED");
  });
});
