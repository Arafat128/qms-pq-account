import { describe, expect, it } from "vitest";
import { boot, PASS } from "./harness";
import { quizPositions, sameWord } from "../src/ui/components/RecoveryPhrase";

const T = 120_000;
const NEW_PASSWORD = "Copper-Kite-58";

describe("password unlock and the 12-word recovery phrase, through the real background", () => {
  it("a new wallet needs a real password; the phrase is created once and shown only with the password", async () => {
    const h = await boot();
    expect((await h.call({ type: "createVault", password: "short" })).code).toBe("WEAK_PASSPHRASE");
    await h.ok({ type: "createVault", password: PASS });
    expect((await h.ok<any>({ type: "getState" })).hasRecoveryPhrase).toBe(false);
    expect((await h.call({ type: "exportBackup" })).code).toBe("NO_RECOVERY_PHRASE");
    const { words } = await h.ok<{ words: string[] }>({ type: "newRecoveryPhrase" });
    expect(words).toHaveLength(12);
    expect((await h.ok<any>({ type: "getState" })).hasRecoveryPhrase).toBe(true);
    expect((await h.call({ type: "newRecoveryPhrase" })).code).toBe("RECOVERY_PHRASE_EXISTS");
    expect((await h.call({ type: "revealRecoveryPhrase", password: PASS + "x" })).code).toBe("BAD_PASSPHRASE");
    expect((await h.ok<any>({ type: "revealRecoveryPhrase", password: PASS })).words).toEqual(words);
    await h.ok({ type: "lock" });
    expect((await h.call({ type: "unlock", password: words.join(" ") })).code).toBe("BAD_PASSPHRASE");
  }, T);

  it("restore takes the backup file, the 12 words and a new password; the old password and the words don't unlock", async () => {
    const h = await boot(); await h.setup();
    const words = (await h.ok<any>({ type: "revealRecoveryPhrase", password: PASS })).words as string[];
    const { blob, filename } = await h.ok<any>({ type: "exportBackup" });
    expect(filename).toMatch(/^pq-wallet-backup-\d{4}-\d{2}-\d{2}\.json$/);
    const h2 = await boot();
    const wrong = [...words]; [wrong[0], wrong[1]] = [wrong[1]!, wrong[0]!];
    if (wrong.join(" ") !== words.join(" ")) {
      const r = await h2.call<any>({ type: "importBackup", blob, phrase: wrong.join(" "), password: NEW_PASSWORD, merge: false });
      expect(r.ok).toBe(false);
    }
    expect((await h2.call({ type: "importBackup", blob, phrase: words.join(" "), password: "weak", merge: false })).code).toBe("WEAK_PASSPHRASE");
    expect((await h2.call({ type: "importBackup", blob, phrase: words.join(" "), merge: false })).code).toBe("WEAK_PASSPHRASE");
    await h2.ok({ type: "importBackup", blob, phrase: words.join(" ").toUpperCase(), password: NEW_PASSWORD, merge: false });
    await h2.ok({ type: "lock" });
    expect((await h2.call({ type: "unlock", password: PASS })).code).toBe("BAD_PASSPHRASE");
    expect((await h2.call({ type: "unlock", password: words.join(" ") })).code).toBe("BAD_PASSPHRASE");
    await h2.ok({ type: "unlock", password: NEW_PASSWORD });
    expect((await h2.ok<any>({ type: "revealRecoveryPhrase", password: NEW_PASSWORD })).words).toEqual(words);
  }, T);

  it("a restored wallet can still propose a key rotation (regression)", async () => {
    const h = await boot(); await h.setup();
    const words = (await h.ok<any>({ type: "revealRecoveryPhrase", password: PASS })).words.join(" ");
    const { blob } = await h.ok<any>({ type: "exportBackup" });
    const h2 = await boot({ restart: undefined });
    const st = await h2.ok<any>({ type: "importBackup", blob, phrase: words, password: NEW_PASSWORD, merge: false });
    expect(st.restoredDevice).toBe(true);
    await h2.ok({ type: "confirmBackup" });
    const r = await h2.call<any>({ type: "executeRotation" });
    expect(r.code).not.toBe("KEYS_EXHAUSTED");
  }, T);
});

describe("onboarding 3-word recovery check", () => {
  it("asks for 3 different positions in order, within the 12 words", () => {
    for (let i = 0; i < 50; i++) {
      const p = quizPositions(12);
      expect(p).toHaveLength(3);
      expect(new Set(p).size).toBe(3);
      expect([...p].sort((a, b) => a - b)).toEqual(p);
      expect(p.every((x) => x >= 0 && x < 12)).toBe(true);
    }
    expect(quizPositions(12, 3, () => 0)).toEqual([1, 2, 3]);
    expect(quizPositions(2)).toEqual([0, 1]);
  });
  it("accepts a word typed with spaces or capitals, and nothing else", () => {
    expect(sameWord("  Abandon ", "abandon")).toBe(true);
    expect(sameWord("abandons", "abandon")).toBe(false);
    expect(sameWord("", "abandon")).toBe(false);
  });
});
