import { describe, expect, it } from "vitest";
import { CORE_ERROR_MESSAGES, describeCoreError } from "./coreErrors";

const CORE_CODES = [
  "BAD_PASSPHRASE", "BAD_BACKUP", "LOCKED", "KEYS_EXHAUSTED", "INVALID_INPUT", "WEAK_PASSPHRASE", "NO_VAULT", "VAULT_EXISTS", "CORRUPTED",
  "NOT_FOUND", "LEAF_STATE", "ROLLBACK_DETECTED", "LEAF_REUSE_REFUSED", "DAILY_LIMIT", "ROTATION_PENDING_FOREIGN", "BACKUP_REQUIRED",
  "KEY_MISMATCH", "CONCURRENT_WRITE", "CHAIN", "BUNDLER", "GAS_CAP", "ZERO_FEE", "CANCEL_GAS_CAPPED", "GAS_LIMIT", "PREFUND_UNAVAILABLE", "FEE_CHANGED",
];

describe("core error messages", () => {
  it("has a specific message for every CoreError code", () => {
    for (const c of CORE_CODES) expect(CORE_ERROR_MESSAGES[c], c).toBeTruthy();
  });
  it("says nothing was signed for the refusals that happen before signing", () => {
    for (const c of ["ROLLBACK_DETECTED", "DAILY_LIMIT", "GAS_CAP", "LEAF_REUSE_REFUSED", "ZERO_FEE"]) expect(describeCoreError(c, "").message).toMatch(/Nothing was signed|nothing was signed/);
  });
  it("explains a capped cancel as high fees with retry, top-up or sponsor advice", () => {
    const m = describeCoreError("CANCEL_GAS_CAPPED", "a cancel with tight limits (1 gas at 2 wei) would cost 2 wei").message;
    expect(m).toMatch(/fees are too high/);
    expect(m).toMatch(/gas cap/);
    expect(m).toMatch(/Retry shortly/);
    expect(m).toMatch(/sponsor/);
    expect(m).not.toMatch(/wei/);
  });
  it("maps an RPC rate limit to its own hint", () => {
    expect(describeCoreError("CHAIN", "batch: the RPC endpoint is rate limiting requests; nothing was signed").code).toBe("RATE_LIMITED");
  });
  it("describes the bundler gas-limit refusal separately from the fee-cost cap", () => {
    const g = describeCoreError("GAS_LIMIT", "the bundler's gas estimate needs a bundle gas limit of 7100000").message;
    expect(g).toMatch(/more gas than the bundler allows/);
    expect(g).not.toMatch(/fee cap/);
    expect(describeCoreError("GAS_CAP", "maximum gas cost 1 wei exceeds the per-op cap").message).toMatch(/fee cap/);
  });
  it("turns an unfunded-account rejection into a funding hint and never leaks internals", () => {
    expect(describeCoreError("BUNDLER", "eth_estimateUserOperationGas: AA21 didn't pay prefund").code).toBe("INSUFFICIENT_FUNDS");
    const m = describeCoreError("CHAIN", "eth_call: http://127.0.0.1:8545 secret detail");
    expect(m.message).not.toContain("127.0.0.1");
    expect(describeCoreError("WHATEVER", "x").message).toBe("The wallet couldn't complete that.");
  });
});
