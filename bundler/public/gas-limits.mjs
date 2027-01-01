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
    const required = minimums[field];
    if (given < BigInt(required)) {
      const message = field + " is below the minimum: required " + required + ", given " + given.toString();
      // Released wallets sign rotation ops below this minimum. Alto API v2 would reject them too, and a retry
      // signs another one-time leaf. Tell the caller to update instead of forwarding the operation.
      if (field === "preVerificationGas" && isLegacyRotationCall(userOp)) {
        return message + ". Update to PQ Wallet v1.2.1 before rotating keys.";
      }
      return message;
    }
  }
  return null;
}

const PROPOSE_SELECTOR = "0x15aaf972"; // proposeKeyRotation(bytes16,bytes32)
const CANCEL_SELECTOR = "0x44100591"; // cancelKeyRotation()

function isLegacyRotationCall(userOp) {
  const data = typeof userOp.callData === "string" ? userOp.callData.toLowerCase() : "";
  return data.startsWith(PROPOSE_SELECTOR) || data.startsWith(CANCEL_SELECTOR);
}
