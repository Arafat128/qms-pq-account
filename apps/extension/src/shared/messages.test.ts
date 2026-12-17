import { describe, expect, it } from "vitest";
import { parseRequest } from "./messages";

describe("message validation", () => {
  it("accepts well-formed requests", () => {
    expect(parseRequest({ type: "getState" })).toEqual({ type: "getState" });
    expect(parseRequest({ type: "reviewSend", to: "0xF5965748F828CA5813a5296F70568310cB04702e", amount: "0.001" })).not.toBeNull();
    expect(parseRequest({ type: "updateSettings", autoLockMinutes: 15 })).not.toBeNull();
  });
  it("rejects unknown types, extra keys, wrong types and out-of-range values", () => {
    const bad: unknown[] = [
      null, 1, "getState", [], { type: "eval" }, { type: "__proto__" }, { type: "getState", extra: 1 },
      { type: "unlock" }, { type: "unlock", password: 5 }, { type: "unlock", password: "x".repeat(1025) }, { type: "unlock", passphrase: "x" },
      { type: "createVault", passphrase: "x" }, { type: "newRecoveryPhrase", words: 12 }, { type: "revealRecoveryPhrase" },
      { type: "exportBackup", passphrase: "x" }, { type: "importBackup", blob: "{}", phrase: 12, merge: false },
      { type: "reviewSend", to: "0x123", amount: "1" }, { type: "reviewSend", to: "0xF5965748F828CA5813a5296F70568310cB04702e", amount: "1e18" },
      { type: "send", reviewId: "../../etc" }, { type: "updateSettings", autoLockMinutes: 0 }, { type: "updateSettings", autoLockMinutes: 2 },
      { type: "updateSettings", rpcUrl: "javascript:alert(1)" }, { type: "createAccount", label: "a\u0000b" }, { type: "createAccount", label: "   " },
      { type: "importBackup", blob: "{}", passphrase: "x" }, Object.create({ type: "getState" }),
    ];
    for (const b of bad) expect(parseRequest(b)).toBeNull();
  });
});
