import { describe, expect, it } from "vitest";
import { isAcceptablePassphrase, scorePassphrase } from "./passphrase";

describe("passphrase meter", () => {
  it("rejects short, common and sequential passphrases", () => {
    for (const p of ["", "password", "Password123!", "qwertyuiop12", "aaaaaaaaaaaaaaaa", "abcd1234efgh"]) expect(isAcceptablePassphrase(p)).toBe(false);
  });
  it("accepts long random passphrases", () => {
    expect(isAcceptablePassphrase("violet-Harbor-58-glacier-Mint")).toBe(true);
    expect(isAcceptablePassphrase("T7#qL!m2@xV9zR4p")).toBe(true);
    expect(scorePassphrase("violet-Harbor-58-glacier-Mint").score).toBeGreaterThanOrEqual(3);
  });
  it("caps the score for anything under 12 characters", () => {
    expect(scorePassphrase("Zq!8#Lm2").score).toBeLessThanOrEqual(1);
  });
});
