import type { Address } from "viem";

export const QMS_TESTNET_CHAIN_ID = 19480;
export const DEFAULT_RPC_URL = "https://rpc.testnet.qms.finance";
export const DEFAULT_BUNDLER_URL = "https://qms-pq-bundler.onrender.com";
export const ENTRYPOINT_V07: Address = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
// Factory address and reserved-leaf boundary are deployment pins: see deployment.ts (re-exported below).
export { PQ_ACCOUNT_FACTORY, NORMAL_LEAVES, PROPOSE_LEAVES, CANCEL_ONLY_LEAVES_START, CANCEL_ONLY_LEAVES } from "./deployment.ts";
import { NORMAL_LEAVES } from "./deployment.ts";

export const TOTAL_LEAVES = 1024;
export const RESERVED_LEAVES = TOTAL_LEAVES - NORMAL_LEAVES;
/**
 * B-08: warn, prepare the next key and recommend a rotation from leaf 900, so the rotation (48 h delay) is proposed and
 * finalized long before the 1008 boundary where ordinary sends stop.
 */
export const WARN_AT = 900;
/** From here the wallet says "rotate now" on every send and in the rotation status (48 leaves before ordinary sends stop). */
export const ROTATE_URGENT_AT = 960;
/** Leaves skipped beyond the highest known use whenever local state is lost, unclear, rolled back or restored. */
export const DEFAULT_SAFETY_MARGIN = 16;
export const MIN_SAFETY_MARGIN = 8;
/**
 * Every backup import adds a uniformly random skip in [0, RESTORE_SKIP_SPAN) on top of the margin, so two devices
 * restored from the same backup start on different, far-apart leaves instead of the same deterministic one.
 */
export const RESTORE_SKIP_SPAN = 128;
/**
 * Unmined-signature gap: every recovery (backup restore or merge, recoverLeafState, rollback detection) moves the
 * ordinary counter to at least RECOVERY_LEAF_GAP past the highest ordinary leaf seen in the chain, the stored ops, the
 * backup and the local counter. An op signed after the last backup that never landed leaves no trace anywhere once
 * storage is wiped, so the leaves it used are covered only by this gap. 32 is twice the default safety margin (16) and
 * the size of the pre-sign guard window: it covers 32 ordinary ops signed and still unmined, far more than the few a
 * wallet can have outstanding (each send waits for its receipt, and pending ops are stored write-ahead). The gap
 * leaves are never signed with. It fits leaves 0-1007 as long as the highest seen leaf is at most 975; above that the
 * counter runs into the end of the ordinary leaves and ordinary sends stop (rotation stays possible).
 */
export const RECOVERY_LEAF_GAP = 32;
/** Random extra skip in [0, RESYNC_JITTER_SPAN) whenever the chain shows leaves this device did not sign. */
export const RESYNC_JITTER_SPAN = 32;
/**
 * E-03: a chain report that ordinary leaves were used is acted on (counter moved, leaves flagged) only when an
 * EntryPoint UserOperationEvent shows each such leaf used. When the report is not backed that way and would skip more
 * than UNPROVEN_JUMP_LIMIT ordinary leaves past the counter, the wallet refuses to sign and moves nothing: one false
 * RPC answer must not be able to use up a key. A smaller unproven jump is still made (and flagged), so a device that
 * cannot read logs keeps working.
 */
export const UNPROVEN_JUMP_LIMIT = 8;
/**
 * C-03: a key the chain no longer trusts is retired at once, but its seed is erased only after the new key has been
 * seen for this many blocks and a second read (every fallback RPC, when configured) agrees. With one RPC the wait is
 * longer, because a reorg or a false answer can only be outlasted, not cross-checked.
 */
export const RETIRE_CONFIRM_BLOCKS = 20;
export const RETIRE_CONFIRM_BLOCKS_SINGLE_RPC = 300;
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
/**
 * Final PQAccountV2.3 per-field gas ceilings, enforced on chain for cancel, propose and finalize:
 * verificationGasLimit <= 600,000, callGasLimit <= 200,000, preVerificationGas <= 150,000.
 */
export const ROTATION_MAX_VERIFICATION_GAS = 600_000n;
export const ROTATION_MAX_CALL_GAS = 200_000n;
export const ROTATION_MAX_PREVERIFICATION_GAS = 150_000n;
/** First UserOp with initCode: account deployment is ~3.7M gas on top of validation. */
export const VERIFICATION_GAS_WITH_DEPLOY = 4_500_000n;
/** v2.4 deployment floor. Forge measured 4,960,965 gas for the counterfactual deploy; 6,000,000 leaves margin and stays under Alto's 7M per-op limit. */
export const V24_VERIFICATION_GAS_WITH_DEPLOY = 6_000_000n;
/**
 * PQAccountV2.4 DEPLOY_GAS_COST_CAP_GWEI (0.05 QMS). A v2.4 deploy is about 6.2M gas, so the ordinary 0.01 QMS cap
 * refuses it above about 1.6 gwei. This cap covers that deploy at realistic testnet fees. The wallet refuses before
 * signing when even this cap is exceeded, so no one-time leaf is used.
 */
export const DEFAULT_MAX_DEPLOY_GAS_COST_WEI = 50_000_000_000_000_000n;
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
/**
 * R5 gas: the wallet's cap for rotation-safety UserOps (propose, cancel, finalize), separate from the cap for ordinary
 * sends, so a gas spike never blocks an emergency cancel. Mirrors PQAccountV2.3 ROTATION_GAS_COST_CAP_GWEI (0.05 QMS):
 * a cancel (440k gas) fits up to about 113 gwei and a propose (570k) up to about 87 gwei. On accounts without that
 * on-chain cap (V2.2) the account's own gas cost cap still applies to these ops.
 */
export const DEFAULT_MAX_ROTATION_GAS_COST_WEI = 50_000_000_000_000_000n;
/**
 * EIP-7623 (calldata floor) is ACTIVE on QMS Testnet 2: verified read-only on 2026-12-17 (eth_estimateGas returns
 * 21000 + 40 per non-zero / 10 per zero calldata byte, and eth_call below that floor fails "intrinsic gas too low";
 * see docs/eip7623-testnet2.md). The core always fits ops to the floor (fitEip7623Floor), which is also safe on a chain
 * without it (only a higher verificationGasLimit, never charged in EntryPoint v0.7 unless used).
 */
export const CHAIN_HAS_EIP7623 = true;
export const DEFAULT_DAILY_LIMIT_WEI = 10_000_000_000_000_000_000n;
