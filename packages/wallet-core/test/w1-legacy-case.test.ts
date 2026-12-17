// W1-02 regression: a legacy backup sealed by an older build with a mixed-case passphrase that happens to be a
// valid 12-word BIP-39 phrase must still restore when the passphrase is typed exactly as it was set.
// Fails on 7bdc547, passes with fixes/w1-legacy-case.patch.
import { describe, expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { openWithPass, sealNew, serializeEnvelope } from "../src/envelope.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

const LEGACY = "Abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon About";
const PW = "Copper-Kite-58";
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };

async function legacyBackup(secret: string) {
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  const blob = await w.exportBackup(PASS2);
  // Older builds sealed with the passphrase as typed (NFKC only, no lower-casing).
  const { envelope, plaintext } = await openWithPass(blob, "qms-pq-backup", PASS2);
  const { data: _d, ...head } = envelope;
  const old = serializeEnvelope((await sealNew("qms-pq-backup", secret, plaintext, head.meta)).envelope);
  return { net, old, address: a.address };
}

describe("W1-02: legacy backup with a mixed-case 12-word passphrase", () => {
  it("restores when the legacy passphrase is typed exactly (no vault yet, legacy call)", async () => {
    const { net, old, address } = await legacyBackup(LEGACY);
    const w2 = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const imp = await w2.importBackup(old, LEGACY);
    expect(imp.imported.map((x) => x.address)).toEqual([address]);
  });

  it("restores when the legacy passphrase is typed exactly and a new device password is chosen", async () => {
    const { net, old, address } = await legacyBackup(LEGACY);
    const w2 = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    const imp = await w2.importBackup(old, LEGACY, { password: PW });
    expect(imp.imported.map((x) => x.address)).toEqual([address]);
    w2.lock();
    expect(await code(w2.unlock(PW))).toBe("ok");
    // The typed legacy secret is not a recovery phrase of this wallet unless it opened the backup as one.
    expect(await w2.hasRecoveryPhrase()).toBe(false);
  });

  it("still rejects a wrong passphrase", async () => {
    const { net, old } = await legacyBackup(LEGACY);
    const w2 = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    expect(await code(w2.importBackup(old, "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about x"))).toBe("BAD_BACKUP");
    expect(await code(w2.importBackup(old, PASS2))).toBe("BAD_BACKUP");
  });

  it("control: a phrase-sealed backup still restores with different case and spacing", async () => {
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    await w.createVault(PASS);
    await w.createAccount("Main");
    const phrase = await w.createRecoveryPhrase();
    const blob = await w.exportBackup();
    const w2 = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    expect(await code(w2.importBackup(blob, "  " + phrase.toUpperCase().split(" ").join("   ") + " ", { password: PW }))).toBe("ok");
    expect(await w2.revealRecoveryPhrase(PW)).toBe(phrase);
  });
});
