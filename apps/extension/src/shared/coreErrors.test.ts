import { describe, expect, it } from "vitest";
import { CORE_ERROR_MESSAGES, describeCoreError } from "./coreErrors";

const CORE_CODES = [
  "BAD_PASSPHRASE", "BAD_BACKUP", "LOCKED", "KEYS_EXHAUSTED", "INVALID_INPUT", "WEAK_PASSPHRASE", "NO_VAULT", "VAULT_EXISTS", "CORRUPTED",
  "NOT_FOUND", "LEAF_STATE", "ROLLBACK_DETECTED", "LEAF_REUSE_REFUSED", "DAILY_LIMIT", "ROTATION_PENDING_FOREIGN", "BACKUP_REQUIRED",
  "KEY_MISMATCH", "CONCURRENT_WRITE", "CHAIN", "BUNDLER", "GAS_CAP",
];

describe("core error messages", () => {
  it("has a specific message for every CoreError code", () => {
    for (const c of CORE_CODES) expect(CORE_ERROR_MESSAGES[c], c).toBeTruthy();
  });
  it("says nothing was signed for the refusals that happen before signing", () => {
    for (const c of ["ROLLBACK_DETECTED", "DAILY_LIMIT", "GAS_CAP", "LEAF_REUSE_REFUSED"]) expect(describeCoreError(c, "").message).toMatch(/Nothing was signed|nothing was signed/);
  });
  it("turns an unfunded-account rejection into a funding hint and never leaks internals", () => {
    expect(describeCoreError("BUNDLER", "eth_estimateUserOperationGas: AA21 didn't pay prefund").code).toBe("INSUFFICIENT_FUNDS");
    const m = describeCoreError("CHAIN", "eth_call: http://127.0.0.1:8545 secret detail");
    expect(m.message).not.toContain("127.0.0.1");
    expect(describeCoreError("WHATEVER", "x").message).toBe("The wallet couldn't complete that.");
  });
});
