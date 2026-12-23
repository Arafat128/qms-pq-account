import { describe, expect, it } from "vitest";
import { checkPassphrase, checkPassword } from "../src/passphrase.ts";
import { isRecoveryPhrase, isRecoveryWord, newRecoveryPhrase, normalizeRecoveryPhrase, RECOVERY_WORDS } from "../src/recovery.ts";
import { CONFLICT } from "../src/leafstate.ts";
import { MemoryStorage } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

let ctr = 1n;
const v = () => ctr++;
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };
const activeRoot = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active").root.slice(2) as string;
const NEW_PASSWORD = "Copper-Kite-58";
const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

async function fresh(net = new FakeNet()) {
  const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  return { net, w, a };
}

describe("12-word recovery phrase (BIP-39)", () => {
  it("generates valid 12-word English phrases, each different", () => {
    const a = newRecoveryPhrase(), b = newRecoveryPhrase();
    expect(RECOVERY_WORDS).toBe(12);
    expect(a.split(" ")).toHaveLength(12);
    expect(isRecoveryPhrase(a)).toBe(true);
    expect(a).not.toBe(b);
    expect(a.split(" ").every(isRecoveryWord)).toBe(true);
  });

  it("normalizes case and spacing, and rejects wrong length, unknown words and a bad checksum", () => {
    expect(normalizeRecoveryPhrase("  ABANDON abandon\tabandon abandon\nabandon abandon abandon abandon abandon abandon abandon About ")).toBe(PHRASE);
    expect(normalizeRecoveryPhrase(PHRASE.split(" ").slice(0, 11).join(" "))).toBeNull();
    expect(normalizeRecoveryPhrase(PHRASE + " abandon")).toBeNull();
    expect(normalizeRecoveryPhrase(PHRASE.replace("about", "abandon"))).toBeNull();
    expect(normalizeRecoveryPhrase(PHRASE.replace("about", "aboutt"))).toBeNull();
    expect(normalizeRecoveryPhrase("four random words here")).toBeNull();
    expect(isRecoveryWord("zoo")).toBe(true);
    expect(isRecoveryWord("zooo")).toBe(false);
  });
});

describe("daily wallet password, separate from the recovery phrase", () => {
  it("accepts a 12+ character password of about 64 bits and still rejects weak ones", () => {
    expect(checkPassword(NEW_PASSWORD).ok).toBe(true);
    expect(checkPassword("short").ok).toBe(false);
    expect(checkPassword("aaaaaaaaaaaa").ok).toBe(false);
    expect(checkPassword("password").ok).toBe(false);
    expect(checkPassword("Kite-58x").ok).toBe(false);
    expect(checkPassword("Kite-58x-Quiet").ok).toBe(true);
    expect(checkPassphrase("Kite-58x").ok).toBe(false);
  });

  it("createVault refuses a weak password", async () => {
    const w = newWallet(new MemoryStorage(), new FakeNet());
    expect(await code(w.createVault("abc"))).toBe("WEAK_PASSPHRASE");
  });

  it("creates the phrase once, reveals it only with the password, and never unlocks with it", async () => {
    const { w } = await fresh();
    expect(await w.hasRecoveryPhrase()).toBe(false);
    expect(await code(w.exportBackup())).toBe("INVALID_INPUT");
    const phrase = await w.createRecoveryPhrase();
    expect(isRecoveryPhrase(phrase)).toBe(true);
    expect(await w.hasRecoveryPhrase()).toBe(true);
    expect(await code(w.createRecoveryPhrase())).toBe("INVALID_INPUT");
    expect(await w.revealRecoveryPhrase(PASS)).toBe(phrase);
    expect(await code(w.revealRecoveryPhrase(PASS + "x"))).toBe("BAD_PASSPHRASE");
    w.lock();
    expect(await code(w.unlock(phrase))).toBe("BAD_PASSPHRASE");
    await w.unlock(PASS);
    expect(await w.revealRecoveryPhrase(PASS)).toBe(phrase);
  }, 120_000);

  it("restores from the backup file and the 12 words, with a new daily password", async () => {
    const { net, w, a } = await fresh();
    const phrase = await w.createRecoveryPhrase();
    const blob = await w.exportBackup();
    const w2 = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    expect(await code(w2.importBackup(blob, phrase.split(" ").reverse().join(" "), { password: NEW_PASSWORD }))).toBe("BAD_BACKUP");
    expect(await code(w2.importBackup(blob, phrase, { password: "weak" }))).toBe("WEAK_PASSPHRASE");
    const imp = await w2.importBackup(blob, "  " + phrase.toUpperCase().split(" ").join("   ") + " ", { password: NEW_PASSWORD });
    expect(imp.imported.map((x) => x.address)).toEqual([a.address]);
    expect(await w2.revealRecoveryPhrase(NEW_PASSWORD)).toBe(phrase);
    w2.lock();
    expect(await code(w2.unlock(phrase))).toBe("BAD_PASSPHRASE");
    expect(await code(w2.unlock(PASS))).toBe("BAD_PASSPHRASE");
    await w2.unlock(NEW_PASSWORD);
    expect(await w2.hasRecoveryPhrase()).toBe(true);
  }, 120_000);

  it("still opens a legacy backup made with an old passphrase", async () => {
    const { net, w, a } = await fresh();
    const blob = await w.exportBackup(PASS2);
    const w2 = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const imp = await w2.importBackup(blob, PASS2);
    expect(imp.imported.map((x) => x.address)).toEqual([a.address]);
    expect(await w2.hasRecoveryPhrase()).toBe(false);
  }, 120_000);
});

describe("key rotation after a restore (regression: all 8 proposal slots were marked conflicted)", () => {
  async function restored() {
    const f = await fresh();
    const phrase = await f.w.createRecoveryPhrase();
    const blob = await f.w.exportBackup();
    const w2 = newWallet(new MemoryStorage(), f.net, { reconcileOnUnlock: false });
    const imp = (await w2.importBackup(blob, phrase, { password: NEW_PASSWORD })).imported[0];
    return { ...f, w2, imp, blob, phrase };
  }

  it("a restored wallet holds its unproven proposal slots back and still proposes on one of them", async () => {
    const { net, w2, imp } = await restored();
    expect(imp.blockedProposeLeaves).toHaveLength(8);
    const r = await w2.executeRotation(imp.id, { allowStaleBackup: true });
    expect(r.send!.leaf).toBeGreaterThanOrEqual(1008);
    expect(r.send!.leaf).toBeLessThan(1016);
    expect(net.reuse).toEqual([]);
  }, 120_000);

  it("a proposal slot an older build marked CONFLICT is reclaimable when nothing better is free", async () => {
    const { net, w2, imp } = await restored();
    const root = activeRoot(w2, imp.id);
    const st = (await (w2 as any).s.leaves.load(root)).state;
    const conflicts: Record<string, string> = {};
    for (let q = 1008; q < 1016; q++) conflicts[q] = CONFLICT;
    await (w2 as any).s.leaves.fastForward(root, 0, st.next, conflicts);
    const r = await w2.executeRotation(imp.id, { allowStaleBackup: true });
    expect(r.send!.leaf).toBeGreaterThanOrEqual(1008);
    expect(r.send!.leaf).toBeLessThan(1016);
    expect(net.reuse).toEqual([]);
  }, 120_000);

  it("never picks a proposal slot used on chain; with all 8 used it refuses before signing", async () => {
    const f = await fresh();
    for (let q = 1008; q < 1015; q++) f.net.markUsed(f.a.address, 0n, q);
    const phrase = await f.w.createRecoveryPhrase();
    const blob = await f.w.exportBackup();
    const w2 = newWallet(new MemoryStorage(), f.net, { reconcileOnUnlock: false });
    const imp = (await w2.importBackup(blob, phrase, { password: NEW_PASSWORD })).imported[0];
    const sent = f.net.sent.length;
    f.net.markUsed(f.a.address, 0n, 1015);
    expect(await code(w2.executeRotation(imp.id, { allowStaleBackup: true }))).toBe("KEYS_EXHAUSTED");
    expect(f.net.sent.length).toBe(sent);
    expect(f.net.reuse).toEqual([]);
  }, 120_000);

  it("with one proposal slot unused on chain, that held-back slot is the one used", async () => {
    const f = await fresh();
    for (let q = 1008; q < 1015; q++) f.net.markUsed(f.a.address, 0n, q);
    const phrase = await f.w.createRecoveryPhrase();
    const w2 = newWallet(new MemoryStorage(), f.net, { reconcileOnUnlock: false });
    const imp = (await w2.importBackup(await f.w.exportBackup(), phrase, { password: NEW_PASSWORD })).imported[0];
    expect(imp.blockedProposeLeaves).toEqual([1015]);
    expect((await w2.executeRotation(imp.id, { allowStaleBackup: true })).send!.leaf).toBe(1015);
    expect(f.net.reuse).toEqual([]);
  }, 120_000);
});
