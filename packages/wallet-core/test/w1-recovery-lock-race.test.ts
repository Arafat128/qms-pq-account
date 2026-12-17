// W1-01 regression: lock() while createRecoveryPhrase / keepRecoveryPhrase wait on storage must never
// store the 12-word recovery phrase sealed under the zeroed session key.
// Fails on 7bdc547, passes with fixes/w1-recovery-lock-race.patch.
import { describe, expect, it } from "vitest";
import { MemoryStorage, STORAGE_KEYS } from "../src/storage.ts";
import { openAppData } from "../src/appdata.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

const PW = "Copper-Kite-58";
const REC = STORAGE_KEYS.app("_recovery");
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };

/** Holds the first storage.get of the _recovery record until release() is called. */
function gateRecoveryRead(st: MemoryStorage) {
  const orig = st.get.bind(st);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let hit = false;
  st.get = async (k: string) => { if (k === REC && !hit) { hit = true; await gate; } return orig(k); };
  return {
    release: () => { st.get = orig; release(); },
    reached: () => hit,
    waitReached: async () => { for (let i = 0; i < 400 && !hit; i++) await new Promise((r) => setTimeout(r, 25)); return hit; },
  };
}

async function opensWithZeroKey(st: MemoryStorage): Promise<boolean> {
  const raw = st.data.get(REC);
  if (!raw) return false;
  return openAppData(new Uint8Array(32), "_recovery", raw).then(() => true, () => false);
}

describe("W1-01: lock() during recovery-phrase storage", () => {
  it("createRecoveryPhrase: a lock during the storage wait never leaves a phrase sealed under a zero key", async () => {
    const st = new MemoryStorage();
    const w = newWallet(st, new FakeNet(), { reconcileOnUnlock: false });
    await w.createVault(PASS);
    const g = gateRecoveryRead(st);
    const p = code(w.createRecoveryPhrase());
    expect(await g.waitReached()).toBe(true);
    w.lock(); // e.g. the auto-lock timer or the Lock button
    g.release();
    const result = await p;
    expect(await opensWithZeroKey(st)).toBe(false);
    expect(result).toBe("LOCKED");
    await w.unlock(PASS);
    // Nothing half-written: the phrase can still be created normally and revealed with the password.
    const phrase = await w.createRecoveryPhrase();
    expect(await w.revealRecoveryPhrase(PASS)).toBe(phrase);
    expect(await code(w.exportBackup())).toBe("ok");
  });

  it("importBackup (keepRecoveryPhrase): a lock during the storage wait never leaves a phrase sealed under a zero key", async () => {
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    const phrase = await w.createRecoveryPhrase();
    const blob = await w.exportBackup();

    const st2 = new MemoryStorage();
    const w2 = newWallet(st2, net, { reconcileOnUnlock: false });
    const g = gateRecoveryRead(st2);
    const p = code(w2.importBackup(blob, phrase, { password: PW }));
    expect(await g.waitReached()).toBe(true);
    w2.lock();
    g.release();
    await p;
    expect(await opensWithZeroKey(st2)).toBe(false);
    if (w2.isLocked()) expect(await code(w2.unlock(PW))).toBe("ok");
    // The restored wallet must still be able to show its phrase and export a backup.
    expect(await code(w2.revealRecoveryPhrase(PW))).not.toBe("CORRUPTED");
    expect(await code(w2.exportBackup())).not.toBe("CORRUPTED");
  });

  it("control: without a lock, create and restore store a phrase that opens with the password only", async () => {
    const st = new MemoryStorage();
    const w = newWallet(st, new FakeNet(), { reconcileOnUnlock: false });
    await w.createVault(PASS);
    const phrase = await w.createRecoveryPhrase();
    expect(await w.revealRecoveryPhrase(PASS)).toBe(phrase);
    expect(await opensWithZeroKey(st)).toBe(false);
  });
});
