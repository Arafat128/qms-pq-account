// Shared UserOp gas limits. The JSON file is the one config the wallet and the bundler both read.
import limits from "../../userop-gas/limits.json" with { type: "json" };

export type GasKind = "sendDeploy" | "send" | "approve" | "swap" | "propose" | "cancel" | "finalize";

export interface GasTriple { verificationGas: number; callGas: number; preVerificationGas: number }

export const USEROP_GAS = limits;

const pct = (n: bigint, percent: number) => (n * BigInt(100 + percent)) / 100n;

export function clampGas(kind: GasKind, g: { verificationGasLimit: bigint; callGasLimit: bigint; preVerificationGas: bigint }) {
  const rotation = kind === "propose" || kind === "cancel" || kind === "finalize";
  const max = rotation ? limits.maximums.rotation : limits.maximums.ordinary;
  const min = limits.minimums;
  const clamp = (v: bigint, lo: number, hi: number) => {
    const low = BigInt(lo), high = BigInt(hi);
    return v < low ? low : v > high ? high : v;
  };
  return {
    verificationGasLimit: clamp(g.verificationGasLimit, min.verificationGas, max.verificationGas),
    callGasLimit: clamp(g.callGasLimit, min.callGas, max.callGas),
    preVerificationGas: clamp(g.preVerificationGas, min.preVerificationGas, max.preVerificationGas),
  };
}

/** Estimate plus the configured margin, then clamped. */
export function marginedGas(kind: GasKind, est: { verificationGasLimit: bigint; callGasLimit: bigint; preVerificationGas: bigint }) {
  return clampGas(kind, {
    verificationGasLimit: pct(est.verificationGasLimit, limits.marginPercent.verificationGas),
    callGasLimit: pct(est.callGasLimit, limits.marginPercent.callGas),
    preVerificationGas: est.preVerificationGas,
  });
}

export function defaultGas(kind: GasKind) {
  const d = limits.defaults[kind];
  return clampGas(kind, {
    verificationGasLimit: BigInt(d.verificationGas),
    callGasLimit: BigInt(d.callGas),
    preVerificationGas: BigInt(d.preVerificationGas),
  });
}

/** True when every default is at least the matching minimum. */
export function defaultsMeetMinimums(): boolean {
  const min = limits.minimums;
  return Object.values(limits.defaults).every((d) =>
    d.verificationGas >= min.verificationGas && d.callGas >= min.callGas && d.preVerificationGas >= min.preVerificationGas);
}
