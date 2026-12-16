import type { Address } from "viem";

export const QMS_TESTNET_CHAIN_ID = 19480;
export const DEFAULT_RPC_URL = "https://rpc.testnet.qms.finance";
export const DEFAULT_BUNDLER_URL = "http://127.0.0.1:4337";
export const ENTRYPOINT_V07: Address = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
// Factory address and reserved-leaf boundary are deployment pins: see deployment.ts (re-exported below).
export { PQ_ACCOUNT_FACTORY, NORMAL_LEAVES, PROPOSE_LEAVES, CANCEL_ONLY_LEAVES_START, CANCEL_ONLY_LEAVES } from "./deployment.ts";
import { NORMAL_LEAVES } from "./deployment.ts";

export const TOTAL_LEAVES = 1024;
export const RESERVED_LEAVES = TOTAL_LEAVES - NORMAL_LEAVES;
/** Warn (and plan a rotation) once 90% of the one-time leaves are consumed. */
export const WARN_AT = Math.ceil(TOTAL_LEAVES * 0.9);
/** Leaves skipped beyond the highest known use whenever local state is lost, unclear, rolled back or restored. */
export const DEFAULT_SAFETY_MARGIN = 16;
export const MIN_SAFETY_MARGIN = 8;
/**
 * Every backup import adds a uniformly random skip in [0, RESTORE_SKIP_SPAN) on top of the margin, so two devices
 * restored from the same backup start on different, far-apart leaves instead of the same deterministic one.
 */
export const RESTORE_SKIP_SPAN = 128;
/** Random extra skip in [0, RESYNC_JITTER_SPAN) whenever the chain shows leaves this device did not sign. */
export const RESYNC_JITTER_SPAN = 32;
/** A-03: how long a send that returned "pending" is still counted against the account's funds (30 minutes). */
export const PENDING_CHARGE_TTL_MS = 30 * 60_000;
/** Leaves at and above the reserved one that must be unused on chain before a signature is produced. */
export const GUARD_WINDOW = 32;
export const SIGN_GRIND = 256;

/** PQAccountV2 validation is ~145k mean, ~298k worst case; the contracts team specifies 320k. */
export const VERIFICATION_GAS_DEPLOYED = 320_000n;
/** V2.2 records a proposal during validation (storage writes + events), so propose ops get a higher floor. */
export const VERIFICATION_GAS_PROPOSE = 400_000n;
/** Tight cancel limits (N-02): verification 320k, call 60k, preVerification 60k = 440k gas, which fits the 0.001 QMS floor cap up to about 2.27 gwei. */
export const CANCEL_VERIFICATION_GAS = 320_000n;
export const CANCEL_CALL_GAS = 60_000n;
export const CANCEL_PREVERIFICATION_GAS = 60_000n;
/**
 * R4-02: fixed propose limits (a propose cannot be gas-estimated: the dummy signature never records the proposal).
 * Verification VERIFICATION_GAS_PROPOSE, call 100k (proposeKeyRotation starts the delay), preVerification 70k
 * (the cancel's 60k plus the two extra call data words, with margin).
 */
export const PROPOSE_CALL_GAS = 100_000n;
export const PROPOSE_PREVERIFICATION_GAS = 70_000n;
/** First UserOp with initCode: account deployment is ~3.7M gas on top of validation. */
export const VERIFICATION_GAS_WITH_DEPLOY = 4_500_000n;
/**
 * The local Alto bundler's max-gas-per-user-op (7M since the bundler was raised so a first send can deploy the
 * account). Alto applies it to the bundle transaction gas limit (AA95 floor x executor multiplier), not to the sum
 * of the UserOp's gas limits; the core mirrors that check with bundlerTxGasBound.
 */
export const MAX_GAS_PER_OP = 7_000_000n;
/** Alto's default executor-gas-multiplier (percent) applied to the bundle gas limit. */
export const BUNDLER_EXECUTOR_GAS_MULTIPLIER = 105n;
/** PQAccountV2.DEFAULT_GAS_COST_CAP_GWEI (0.01 QMS); the on-chain cap applies too when it is lower. */
export const DEFAULT_MAX_GAS_COST_WEI = 10_000_000_000_000_000n;
export const DEFAULT_DAILY_LIMIT_WEI = 100_000_000_000_000_000n;
