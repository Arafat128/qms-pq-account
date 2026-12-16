import { describe, expect, it } from "vitest";
import { CORE_ERROR_MESSAGES, describeCoreError } from "./coreErrors";

const CORE_CODES = [
  "BAD_PASSPHRASE", "BAD_BACKUP", "LOCKED", "KEYS_EXHAUSTED", "INVALID_INPUT", "WEAK_PASSPHRASE", "NO_VAULT", "VAULT_EXISTS", "CORRUPTED",
  "NOT_FOUND", "LEAF_STATE", "ROLLBACK_DETECTED", "LEAF_REUSE_REFUSED", "DAILY_LIMIT", "ROTATION_PENDING_FOREIGN", "BACKUP_REQUIRED",
  "KEY_MISMATCH", "CONCURRENT_WRITE", "CHAIN", "BUNDLER", "GAS_CAP", "ZERO_FEE", "CANCEL_GAS_CAPPED", "GAS_LIMIT", "PREFUND_UNAVAILABLE", "FEE_CHANGED",
  "ROTATION_GAS_CAPPED", "INSUFFICIENT_FUNDS", "FOREIGN_SIGNER",
];

describe("core error messages", () => {
  it("has a specific message for every CoreError code", () => {
    for (const c of CORE_CODES) expect(CORE_ERROR_MESSAGES[c], c).toBeTruthy();
  });
  it("says nothing was signed for the refusals that happen before signing", () => {
    for (const c of ["ROLLBACK_DETECTED", "DAILY_LIMIT", "GAS_CAP", "LEAF_REUSE_REFUSED", "ZERO_FEE"]) expect(describeCoreError(c, "").message).toMatch(/Nothing was signed|nothing was signed/);
  });
  it("explains capped cancels and rotation steps as high fees, points to the cap on the rotation screen, and leaks no numbers", () => {
    for (const c of ["CANCEL_GAS_CAPPED", "ROTATION_GAS_CAPPED"]) {
      const m = describeCoreError(c, "a cancel with tight limits (1 gas at 2 wei) would cost 2 wei").message;
      expect(m).toMatch(/fees are too high/);
      expect(m).toMatch(/rotation gas cap/);
      expect(m).toMatch(/Nothing was signed/);
      expect(m).toMatch(/Key rotation screen/);
      expect(m).not.toMatch(/wei|sponsor/);
    }
    expect(describeCoreError("CANCEL_GAS_CAPPED", "").message).toMatch(/cancel/);
  });
  it("uses the core's funds codes, never text matching on chain errors", () => {
    expect(describeCoreError("INSUFFICIENT_FUNDS", "").code).toBe("INSUFFICIENT_FUNDS");
    expect(describeCoreError("PREFUND_UNAVAILABLE", "balance unavailable: insufficient funds for gas").code).toBe("PREFUND_UNAVAILABLE");
    expect(describeCoreError("PREFUND_UNAVAILABLE", "").message).toMatch(/^Balance unavailable/);
    expect(describeCoreError("CHAIN", "fetch failed: insufficient funds for gas * price + value").code).toBe("CHAIN");
  });
  it("explains a paused send after a foreign key use", () => {
    expect(describeCoreError("FOREIGN_SIGNER", "WARNING: leaf 5 ...").message).toMatch(/paused/);
  });
  it("maps an RPC rate limit to its own hint", () => {
    expect(describeCoreError("CHAIN", "batch: the RPC endpoint is rate limiting requests; nothing was signed").code).toBe("RATE_LIMITED");
  });
  it("describes the bundler gas-limit refusal separately from the fee-cost cap", () => {
    const g = describeCoreError("GAS_LIMIT", "the bundler's gas estimate needs a bundle gas limit of 7100000").message;
    expect(g).toBe("The network asked for more gas than your account allows. Nothing was signed. Try again later.");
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

describe("R5 real-core codes: plain copy", () => {
  it("LEAF_UNVERIFIED, including when the network sources disagree", () => {
    const a = describeCoreError("LEAF_UNVERIFIED", "Couldn't verify who used key slot 3.");
    expect(a.code).toBe("LEAF_UNVERIFIED");
    expect(a.message).toMatch(/Sends are paused/);
    const b = describeCoreError("LEAF_UNVERIFIED", "The RPCs disagree about this account's key use (x).");
    expect(b.message).toMatch(/^Your network sources disagree, so sends are paused until they match\./);
  });
  it("LEAF_STATE points to Recover from chain", () => {
    expect(describeCoreError("LEAF_STATE", "this key's one-time-key records are missing").message).toMatch(/Recover from chain/);
  });
  it("FEE_CHANGED never signs a new leaf without a confirm", () => {
    const m = describeCoreError("FEE_CHANGED", "the earlier signed propose").message;
    expect(m).toMatch(/Nothing new was signed/);
    expect(m).toMatch(/confirm signing a new one/);
  });
  it("proposing on an undeployed account says to deploy first", () => {
    const d = describeCoreError("INVALID_INPUT", "this account is not deployed yet, and PQAccountV2.3 rejects a rotation proposal bundled with deployment; deploy the account first");
    expect(d.code).toBe("NOT_DEPLOYED");
    expect(d.message).toMatch(/isn't deployed yet/);
    expect(describeCoreError("INVALID_INPUT", "bad amount").message).toBe("That request isn't valid.");
  });
  it("no message leaks core API names", () => {
    for (const c of ["LEAF_UNVERIFIED", "LEAF_STATE", "FEE_CHANGED", "GAS_LIMIT"]) expect(describeCoreError(c, "").message).not.toMatch(/recoverLeafState|allowNewLeaf|acknowledgeForeignLeaves|wei/);
  });
});
