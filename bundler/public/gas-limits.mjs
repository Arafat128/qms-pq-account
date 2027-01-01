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

/** Returns an error message when a UserOp is below a shared minimum, otherwise null. */
export function gasMinimumError(userOp, minimums = GAS_MINIMUMS) {
  if (!userOp || typeof userOp !== "object") return null;
  for (const field of ["verificationGasLimit", "callGasLimit", "preVerificationGas"]) {
    const given = parseGas(userOp[field]);
    if (given === null) continue;
    const required = minimums[field];
    if (given < BigInt(required)) {
      return field + " is below the minimum: required " + required + ", given " + given.toString();
    }
  }
  return null;
}
