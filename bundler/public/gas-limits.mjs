// Minimum UserOp gas limits, read from the same file the wallet uses.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const LIMITS_URL = new URL("../../packages/userop-gas/limits.json", import.meta.url);

export function loadGasMinimums(url = LIMITS_URL) {
  const parsed = JSON.parse(readFileSync(url, "utf8"));
  const min = parsed?.minimums;
  for (const field of ["verificationGas", "callGas", "preVerificationGas"]) {
    if (!Number.isInteger(min?.[field]) || min[field] <= 0) {
      throw new Error("packages/userop-gas/limits.json is missing a positive integer minimum for " + field);
    }
  }
  return {
    verificationGasLimit: min.verificationGas,
    callGasLimit: min.callGas,
    preVerificationGas: min.preVerificationGas,
  };
}

export const GAS_MINIMUMS = loadGasMinimums();
export const GAS_LIMITS_PATH = fileURLToPath(LIMITS_URL);

function parseGas(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value)) return BigInt(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return BigInt(value);
  return null;
}

/**
 * Returns an error message when a UserOp is below a shared minimum, or when a gas
 * field is missing or not a value this proxy can parse. Otherwise null.
 * Fail closed: an unreadable limit is not treated as "above the minimum".
 */
export function gasMinimumError(userOp, minimums = GAS_MINIMUMS) {
  if (!userOp || typeof userOp !== "object" || Array.isArray(userOp)) {
    return "UserOperation must be an object";
  }
  for (const field of ["verificationGasLimit", "callGasLimit", "preVerificationGas"]) {
    const given = parseGas(userOp[field]);
    if (given === null) {
      return field + " is missing or not a hex or decimal gas value";
    }
    const required = field === "preVerificationGas" ? legacyPreVerificationFloor(userOp, minimums[field]) : minimums[field];
    if (given < BigInt(required)) {
      return field + " is below the minimum: required " + required + ", given " + given.toString();
    }
  }
  return null;
}

// Released wallets (v1.1.0 to v1.2.0 and main 42940cf) sign rotation ops with fixed limits before sending:
// propose preVerificationGas 70000, cancel 60000. The shared minimum of 90000 rejects them after the one-time
// leaf is signed, and a retry signs another leaf. Until those wallets are gone, a direct proposeKeyRotation or
// cancelKeyRotation call may use the lowest limit those wallets sign (60000). Ordinary sends keep 90000.
// TODO: remove this legacy floor once wallets older than the shared 90000 minimum are phased out.
const LEGACY_ROTATION_PRE_VERIFICATION_GAS = 60000;
const PROPOSE_SELECTOR = "0x15aaf972"; // proposeKeyRotation(bytes16,bytes32)
const CANCEL_SELECTOR = "0x44100591"; // cancelKeyRotation()

function legacyPreVerificationFloor(userOp, shared) {
  const data = typeof userOp.callData === "string" ? userOp.callData.toLowerCase() : "";
  if (data.startsWith(PROPOSE_SELECTOR) || data.startsWith(CANCEL_SELECTOR)) {
    return Math.min(shared, LEGACY_ROTATION_PRE_VERIFICATION_GAS);
  }
  return shared;
}
