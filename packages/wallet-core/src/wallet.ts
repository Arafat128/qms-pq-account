import { decodeFunctionData, encodeFunctionData, getAddress, isAddress, isHex, toHex, type Address, type Hex } from "viem";
import { bytesToHex, ctEqual, hexToBytes, randomBytes, zeroize } from "./bytes.ts";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8 } from "./bytes.ts";
import { AA_REASON, LogScanError, RpcBundlerClient, RpcChainReader, type AccountChainState, type BundlerClient, type ChainReader, type LandedUserOp } from "./chain.ts";
import { attributeLeaves, attributionWarnings, landedByLeaf, type Attribution } from "./attrib.ts";
import { FailoverBundler, type SelfBundler } from "./bundlers.ts";
import { deletePendingOp, loadPendingOps, mergeStoredPendingOps, pendingOpsFromJson, pendingOpsToJson, putPendingOp, type StoredPendingOp } from "./pendingops.ts";
import {
  DEFAULT_BUNDLER_URL, DEFAULT_DAILY_LIMIT_WEI, DEFAULT_MAX_GAS_COST_WEI, DEFAULT_RPC_URL, DEFAULT_SAFETY_MARGIN,
  ENTRYPOINT_V07, GUARD_WINDOW, MIN_SAFETY_MARGIN, CANCEL_ONLY_LEAVES, CANCEL_ONLY_LEAVES_START, NORMAL_LEAVES, QMS_TESTNET_CHAIN_ID,
  RESERVED_LEAVES, RESTORE_SKIP_SPAN, ROTATE_URGENT_AT, DEFAULT_MAX_ROTATION_GAS_COST_WEI, DEFAULT_MAX_DEPLOY_GAS_COST_WEI, PROPOSE_LEAVES, RECOVERY_LEAF_GAP, RESYNC_JITTER_SPAN, RETIRE_CONFIRM_BLOCKS, RETIRE_CONFIRM_BLOCKS_SINGLE_RPC, UNPROVEN_JUMP_LIMIT, ROTATION_MAX_CALL_GAS, ROTATION_MAX_PREVERIFICATION_GAS, ROTATION_MAX_VERIFICATION_GAS, SIGN_GRIND, TOTAL_LEAVES, VERIFICATION_GAS_DEPLOYED, VERIFICATION_GAS_PROPOSE, VERIFICATION_GAS_WITH_DEPLOY, V24_VERIFICATION_GAS_WITH_DEPLOY, CANCEL_VERIFICATION_GAS, CANCEL_CALL_GAS, CANCEL_PREVERIFICATION_GAS, PROPOSE_CALL_GAS, PROPOSE_PREVERIFICATION_GAS, WARN_AT,
} from "./constants.ts";
import { USEROP_GAS, defaultGas, marginedGas, type GasKind } from "./useropGas.ts";

/** Which shared-config default applies to an ordinary call. Approve and swap are recognised by the inner selector. */
function callKind(callData: string): GasKind {
  const d = callData.toLowerCase();
  if (d.includes("095ea7b3")) return "approve";
  if (d.includes("38ed1739")) return "swap";
  return "send";
}

/** The shared fallback before the ceiling clamp, so a clamp that cuts it can be refused. */
function rawDefaultGas(kind: GasKind) {
  const d = USEROP_GAS.defaults[kind];
  return { verificationGasLimit: BigInt(d.verificationGas), callGasLimit: BigInt(d.callGas), preVerificationGas: BigInt(d.preVerificationGas) };
}

/** Measured gas for this operation kind, from the shared config. */
function measuredFloor(kind: GasKind) {
  const m = USEROP_GAS.measured[kind];
  return { verificationGasLimit: BigInt(m.verificationGas), callGasLimit: BigInt(m.callGas), preVerificationGas: BigInt(m.preVerificationGas) };
}

function below(name: string, got: bigint, need: bigint): string | null {
  return got < need ? name + " " + got + " is below " + need : null;
}
import { KDF_DEFAULT, openWithPass, type KdfProgress, parseEnvelope, sealData, sealNew, serializeEnvelope, validateKdf, type Envelope, type EnvelopeMeta, type KdfParams } from "./envelope.ts";
import { BundlerRejection, BundlerUncertain, CoreError, WalletError, fail, markNothingSigned, type CoreErrorCode } from "./errors.ts";
import { CONFLICT, LeafStore, UNPROVEN, type LeafState } from "./leafstate.ts";
import { WALLET_LMOTS, WALLET_LMS, buildTree, lmsSignAt, lmsVerify, treeRoot, type LmsTree } from "./lms.ts";
import { withLock } from "./lock.ts";
import { openAppData, sealAppData, validAppDataName } from "./appdata.ts";
import { checkPassphrase, checkPassword } from "./passphrase.ts";
import { newRecoveryPhrase, normalizeRecoveryPhrase } from "./recovery.ts";
import { isUnsigned, loadRotationOps, mergeRotationOps, putRotationOp, rotationOpsFromJson, rotationOpsToJson, updateRotationOps } from "./rotops.ts";
import { STORAGE_KEYS, type StorageAdapter } from "./storage.ts";
import { ACCOUNT_ABI, DEFAULT_BUNDLER_GAS_LIMITS, FACTORY_ABI, bundleGasFigures, fitEip7623Floor, dummySignature, nonceForLeaf, packUserOp, predictAccountAddress, userOpHash, type BundlerGasLimits, type UserOperationV07 } from "./userop.ts";
import { BACKUP_FORMAT, decodeVault, encodeVault, validLabel, wipeVault, type AccountRecord, type KeyRecord, type LeafSnapshot, type VaultData } from "./vaultdata.ts";
import { accountVersionOf, factoryByVersion, newestDeployedFactory, type AccountVersion } from "./factories.ts";
import { BUILTIN_TOKENS, MIGRATION_DEPLOY_SEED_WEI, MIGRATION_GAS_RESERVE_WEI, encodeErc20Transfer, type MigrationAsset, type MigrationRecord } from "./migration.ts";

const UPDATE_WALLET = "Update PQ Wallet to v1.2.1";

/** Bundler refusals that mean this signed rotation op cannot land until the wallet is updated. */
function rotationUpdateReject(message: string): boolean {
  return /PQ Wallet v1\.2\.1/i.test(message)
    || (/preVerificationGas/i.test(message) && /(not enough|below the minimum|underpriced|too low)/i.test(message));
}

function isRotationCall(callData: string): boolean {
  const d = callData.toLowerCase();
  return d.startsWith("0x15aaf972") || d.startsWith("0x44100591");
}

function updateRotationError(why: string): never {
  throw new CoreError("BUNDLER", UPDATE_WALLET + ". The bundler rejected this key-rotation step (" + why + "). No new one-time key was used.");
}

export interface WalletCoreOptions {
  storage: StorageAdapter;
  rpcUrl?: string;
  bundlerUrl?: string;
  chain?: ChainReader;
  bundler?: BundlerClient;
  fetch?: (input: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<any>;
  /** Testnet only: anything other than 19480 is refused. */
  chainId?: number;
  /** Argon2id parameters; values below 64 MiB / t=3 are refused. */
  kdf?: KdfParams;
  safetyMargin?: number;
  /** Refuse any UserOp whose maximum gas cost (all limits x maxFeePerGas) exceeds this. Default 0.01 QMS (the PQAccountV2 default cap). */
  maxGasCostWei?: bigint;
  /**
   * Cap for rotation-safety UserOps (propose, cancel, finalize), kept separate so a fee spike never blocks an emergency
   * cancel. Default 0.05 QMS (PQAccountV2.3 ROTATION_GAS_COST_CAP_GWEI). The account's on-chain cap for these ops
   * still applies (rotationGasCostCapGwei on V2.3, the normal gasCostCapGwei on V2.2).
   */
  maxRotationGasCostWei?: bigint;
  receiptTimeoutMs?: number;
  receiptPollMs?: number;
  /** Random extra leaf skip on every backup import, in [0, span). Default 128. Tests may pass 0. */
  restoreSkipSpan?: number;
  /** Random extra leaf skip whenever the chain is ahead of local state, in [0, span). Default 32. */
  resyncJitterSpan?: number;
  /**
   * R5-3: after unlock, check every account's pending-send charges against the chain in the background and clear the
   * ones that provably can no longer land (see reconcilePendingSends). Default true; the result is lastPendingReconcile().
   */
  reconcileOnUnlock?: boolean;
  /** Called with 0..1 while Argon2id runs (create, unlock, backup export and import). */
  onKdfProgress?: KdfProgress;
  /** The bundler's max-gas-per-user-op and executor-gas-multiplier (percent). Default: MAX_GAS_PER_OP and BUNDLER_EXECUTOR_GAS_MULTIPLIER, Alto's committed config. */
  bundlerGasLimits?: Partial<BundlerGasLimits>;
  /** R5: other RPC endpoints of chain 19480, used for the attribution log scan when the main RPC fails or rate limits. */
  rpcFallbackUrls?: string[];
  /** R5: more bundler URLs after bundlerUrl. A signed op is handed unchanged to the next one when a bundler fails, refuses or censors it. */
  bundlerUrls?: string[];
  /** R5: bundler clients to fail over between (instead of bundler / bundlerUrl / bundlerUrls). */
  bundlers?: BundlerClient[];
  /** R5: last-resort self-bundling (EntryPoint.handleOps from a funded EOA the owner chose) for a censored signed op. */
  selfBundler?: SelfBundler;
  /** R5: blocks an op may stay out while the chain moves on before it is resent elsewhere. Default 10. */
  censorshipBlocks?: number;
}

/** Read-only chain view of one account: never generates keys, never writes, never signs. */
export interface AccountStatus {
  accountId: string; address: Address; deployed: boolean; epoch: number;
  /** Current daily limit for native QMS (on chain once deployed, else the limit the address commits to). */
  dailyLimitWei: bigint;
  remainingTodayWei: bigint;
  /** Pending daily-limit increase (48-hour security delay), when one is scheduled and not yet active. */
  pendingDailyLimit?: { valueWei: bigint; executeAfter: number } | null;
  /** The chain's key is one this wallet holds. false means signing is refused (KEY_MISMATCH). */
  keyHeld: boolean;
  rotation: { phase: RotationPhase; executeAfter?: number; chainTime: number };
}

export interface AccountInfo {
  id: string; label: string; address: Address; epoch: number; createdAt: string; pendingRotation: boolean; backupStale: boolean;
  /** Initial daily limit (wei) the account was created with; later changes live on chain. */
  dailyLimitWei: bigint;
}

export interface CreateAccountOptions {
  /** PQAccountV2 initial daily limit for native QMS, in wei. Part of the address. Default 0.1 QMS. */
  dailyLimitWei?: bigint | string | number;
  /** Factory version. Default: the newest factory that has a pinned address (v2.2 until v2.4 is deployed). */
  factoryVersion?: AccountVersion;
}

export interface MigrationPlan {
  fromId: string;
  fromAddress: Address;
  fromVersion: AccountVersion;
  toId: string | null;
  toAddress: Address | null;
  factoryReady: boolean;
  status: MigrationRecord["status"] | "idle";
  assets: MigrationAsset[];
  remaining: MigrationAsset[];
  lastError: string | null;
  steps: string[];
  /** Set when start would reuse a free v2.4 account whose label is not the usual "<label> v2.4". */
  reuseCandidate: { id: string; label: string; address: Address } | null;
  /** Present on migrateStep when that call signed or resent a UserOp, so the extension can record Activity. */
  lastSend?: SendResult;
}

export interface LeafStatus {
  /** Leaves of the active key consumed locally (signed, burned or skipped). */
  used: number;
  total: number;
  /** used >= 900 (WARN_AT): propose a rotation now (the security delay is 48 h by default). */
  warn: boolean;
  /** used >= 960 (ROTATE_URGENT_AT): only a few ordinary sends are left before 1008; rotate now. */
  urgent: boolean;
  /** Leaves still usable for ordinary operations (below 1008). */
  remaining: number;
  normalLimit: number; reservedLeaves: number; mustRotate: boolean; epoch: number; pendingRotation: boolean; backupStale: boolean;
  state: "ok" | "missing" | "unclear";
}

/**
 * B-02: signed-set accounting of one key's leaves, read-only. foreign lists leaves used on chain that this wallet never
 * bound to a message, i.e. signed by someone else holding the key (or by another device restored from the same
 * backup). A resync moving localNext past them does not make them ours: alert on foreign, not on counter progress.
 */
export interface LeafUsageReport {
  accountId: string; address: Address; deployed: boolean;
  /** Epoch of the key the chain trusts (the initial key while undeployed). */
  epoch: number;
  /** This wallet's leaf counter for that key (every leaf below it is consumed locally). */
  localNext: number;
  usedOnChain: number[];
  /** Leaves this wallet bound to a message (signed, or reserved for signing). */
  signedHere: number[];
  /**
   * Leaves used on chain that this wallet never bound, plus (R4-03) leaves it bound whose landed UserOp has a
   * different userOpHash than the one this wallet signed for that leaf (someone else holding the key used it first).
   */
  foreign: number[];
  /**
   * R5: true only when every used leaf is attributed (ours or foreign) from complete, consistent evidence. false means
   * some leaves are unverified or a read was incomplete: never treat that as safe.
   */
  attributed: boolean;
  /**
   * R5: used leaves whose user could not be verified (logs unreadable or incomplete, a used nonce with no
   * UserOperationEvent, unreadable local leaf records). Not ours, not proven foreign.
   */
  unverified: number[];
  /** R5: "key-compromise" only when foreign is non-empty (complete evidence); "unverified" for the softer warning. */
  alert: "key-compromise" | "unverified" | null;
  /** R5: plain-words reasons the evidence is incomplete. */
  gaps: string[];
  /** R5: the warnings to show, distinct for foreign and unverified leaves. */
  warnings: string[];
}

export interface SendRequest {
  accountId: string; to: string; valueWei: bigint | string | number; data?: Hex;
  /**
   * E-05: the highest maxFeePerGas and maxPriorityFeePerGas (wei) the user reviewed. If the bundler's price at signing
   * time is above either, nothing is signed (FEE_CHANGED). Absent: no reviewed ceiling (library callers).
   */
  maxFeePerGasWei?: bigint | string | number;
  maxPriorityFeePerGasWei?: bigint | string | number;
}

export interface SendResult {
  userOpHash: Hex; leaf: number; epoch: number; status: "included" | "reverted" | "pending";
  txHash?: Hex; blockNumber?: bigint; actualGasUsed?: bigint; actualGasCost?: bigint; reason?: string; deployedAccount: boolean;
  warning?: string;
  /** R4-01 / C7: true when this is an earlier signed rotation op of this wallet sent again unchanged (no new signature). */
  rebroadcast?: boolean;
}

export interface GasQuote {
  callGasLimit: bigint; verificationGasLimit: bigint; preVerificationGas: bigint; totalGas: bigint;
  maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; maxCostWei: bigint; deploysAccount: boolean; leaf: number;
  /** The prefund check buildAndSend runs (balance >= max(0, prefund + pending - deposit) + value + pending value). */
  prefund: PrefundStatus;
}

/** R5 gas: fee caps the wallet applies (getGasCaps). All values in wei or gas. */
export interface GasCaps {
  /** Ordinary sends: the lower of the wallet's maxGasCostWei and the account's gasCostCapGwei. */
  normalCapWei: bigint;
  /** Propose, cancel and finalize: the lower of the wallet's maxRotationGasCostWei and what the account accepts. */
  rotationCapWei: bigint;
  /** true when the account has its own on-chain rotation cap (V2.3); false on V2.2, where the normal cap binds rotation ops too. */
  onChainRotationCap: boolean;
  cancelGas: bigint; proposeGas: bigint;
  /** Highest maxFeePerGas at which a cancel / a propose still fits rotationCapWei. */
  cancelMaxFeePerGas: bigint; proposeMaxFeePerGas: bigint;
}

export type RotationPhase = "not-proposed" | "proposed" | "ready" | "foreign-pending" | "half-pending" | "foreign-half-pending";

/**
 * On-chain pending rotation, read-only. pending is true whenever pendingKeyRotation() has a non-zero root,
 * including half-pending proposals (recorded in validation, executeAfter 0). isOurs: the pending key is this
 * wallet's planned next key. A pending rotation with isOurs false was proposed by someone else holding the key.
 */
export interface PendingRotationStatus {
  accountId: string; address: Address; deployed: boolean;
  pending: boolean; halfPending: boolean; I: Hex | null; root: Hex | null; executeAfter: number;
  isOurs: boolean; phase: RotationPhase; chainTime: number;
}

export interface RotationPlan {
  accountId: string; address: Address; currentEpoch: number; nextEpoch: number; newI: Hex; newRoot: Hex;
  used: number; total: number; remaining: number; warn: boolean; urgent: boolean; mustRotate: boolean; backupStale: boolean;
  /** true from leaf 900 on, or when a foreign rotation is pending. */
  recommended: boolean;
  summary: string;
  /** Where the on-chain rotation stands. foreign-pending: a key this wallet does not hold was proposed; cancel it. */
  phase: RotationPhase;
  /** Unix seconds after which finalize is valid (proposed / ready / foreign-pending). */
  executeAfter?: number;
  onchainLeavesUsed: number;
}

export interface RotationResult {
  /** proposed: proposeKeyRotation landed, call again after executeAfter. waiting: delay not over, nothing sent.
   *  finalized: the new key is active (finalizeKeyRotation). half-pending: the proposal was recorded but its
   *  execution did not start the delay (executeAfter 0); cancel it with cancelRotation, then propose again.
   *  finalize-failed: the finalize was included but the new key is not active; a leaf of the new key was used.
   *  finalize-pending: the finalize was sent but no receipt arrived yet; the new key is not confirmed active.
   *  propose-pending: the proposal was sent but no receipt arrived yet; it is not confirmed on chain (C6).
   *  Calling executeRotation again in either pending phase resends the same signed op; it never signs a second one
   *  while the first can still land (C7). */
  phase: "proposed" | "propose-pending" | "waiting" | "finalized" | "finalize-pending" | "half-pending" | "finalize-failed";
  /** finalize-failed only: true, because an included finalize spends its leaf of the new key even when it reverts. */
  newKeyLeafUsed?: boolean;
  /** finalize-failed only: what happened and what to do next. */
  message?: string;
  txHash?: Hex; userOpHash?: Hex; executeAfter?: number; newEpoch: number; newRoot: Hex; send?: SendResult;
}

export interface ImportResult {
  /** blockedCancelLeaves is always empty: cancel-only slots stay usable after recovery. */
  imported: { id: string; label: string; address: Address; epoch: number; nextLeaf: number; onchainMaxUsed: number; backupNext: number; skippedLeaves: number; blockedProposeLeaves: number[]; blockedCancelLeaves: number[] }[];
  skipped: { address: Address; reason: string }[];
  warning: string;
}

interface PendingCharge { hash: Hex; epoch: bigint; leaf: number; prefund: bigint; value: bigint; at: number }

/** A send this wallet signed whose outcome is not known yet; its prefund and value are held against the account's funds. */
export interface PendingSend { userOpHash: Hex; leaf: number; epoch: number; prefundWei: bigint; valueWei: bigint; since: number }

/**
 * R5-3: why a pending charge was cleared. landed: its own userOpHash used its leaf (included or reverted, so the chain
 * funds already reflect it). foreign: a different UserOp used its leaf (its nonce is consumed, so it can never land),
 * which means someone else signed with this key (complete log evidence only; flagged, ordinary sends pause).
 * unverified: the leaf is used, so the op can never land, but the logs could not be read completely or show no event
 * for it, so it is not known who used it: released with a softer warning, never flagged as foreign (R5 attribution).
 * rotated: the chain trusts a newer key, so the op's nonce key can never validate again. There is no timeout reason:
 * a charge whose leaf is unused stays held.
 */
export type PendingClearReason = "landed" | "foreign" | "unverified" | "rotated";
export interface PendingReconcileReport {
  accountId: string; address: Address;
  cleared: { userOpHash: Hex; leaf: number; epoch: number; reason: PendingClearReason }[];
  /** Charges still held: their leaf is unused on chain under a key the chain still trusts, so they may still land. */
  held: number;
  warning?: string;
}

/**
 * R5-1: on-chain uses of this account's leaves that this install's leaf journal cannot explain (not bound here, so not
 * signed by this install or the backups it restored). flagged blocks ordinary sends until acknowledgeForeignLeaves;
 * rotation (propose, cancel, finalize) stays allowed, since it is the fix when someone else holds the key.
 */
export interface ForeignLeafAlert {
  accountId: string; address: Address; epoch: number; flagged: number[]; acknowledged: number[];
  /** R5 review: used leaves whose user could not be confirmed; they pause ordinary sends (LEAF_UNVERIFIED) until rechecked or acknowledged. */
  unverified: number[];
  /** Outside review: ways the configured RPCs disagreed during the cross-checked scans; non-empty pauses ordinary sends. */
  rpcDisagreement?: string[];
}

/** Result of the prefund check estimate() runs; send refuses with code and message when ok is false. */
export type PrefundStatus =
  | { ok: true; balanceWei: bigint; depositWei: bigint; neededFromBalanceWei: bigint; pendingPrefundWei: bigint; pendingValueWei: bigint }
  | { ok: false; code: CoreErrorCode; message: string };

/**
 * R4-07: the pending-send ledger is an encrypted app-data record (sealed under the vault key like putAppData), stored
 * through the wallet's StorageAdapter at STORAGE_KEYS.app(pendingLedgerName(address)). The "_" prefix is reserved for
 * the core: putAppData and getAppData refuse it.
 */
export const pendingLedgerName = (account: Address): string => "_pending:" + account.slice(2).toLowerCase();
/** R5-1: the encrypted record of unexplained (foreign) leaf uses of one key epoch. */
export const foreignRecordName = (account: Address, epoch: number): string => "_foreign:" + account.slice(2).toLowerCase() + ":" + epoch;
const FOREIGN_WARNING = (leaves: number[]) => "WARNING: leaf " + leaves.join(", ") + " was used on chain by a UserOp this wallet did not sign; someone else may hold this key.";

/** App data names starting with "_" are reserved for the core's own records. */
/** Sealed sidecar holding the 12-word recovery phrase (reserved name: not reachable through putAppData). */
const RECOVERY_RECORD = "_recovery";
const appName = (name: unknown): string => {
  const n = validAppDataName(name);
  if (n.startsWith("_")) fail("INVALID_INPUT", "app data names starting with _ are reserved");
  return n;
};

const big = (v: unknown): bigint | null => (typeof v === "string" && /^(0|[1-9][0-9]{0,77})$/.test(v) ? BigInt(v) : null);
function decodeLedger(text: string): PendingCharge[] | null {
  let j: unknown;
  try { j = JSON.parse(text); } catch { return null; }
  const r = j as { v?: unknown; items?: unknown };
  if (!r || r.v !== 1 || !Array.isArray(r.items)) return null;
  const out: PendingCharge[] = [];
  for (const x of r.items as Record<string, unknown>[]) {
    const epoch = big(x?.epoch), prefund = big(x?.prefund), value = big(x?.value);
    if (epoch === null || prefund === null || value === null || typeof x.hash !== "string" || !/^0x[0-9a-f]{64}$/.test(x.hash)) return null;
    if (!Number.isInteger(x.leaf) || (x.leaf as number) < 0 || (x.leaf as number) >= TOTAL_LEAVES || !Number.isFinite(x.at)) return null;
    out.push({ hash: x.hash as Hex, epoch, leaf: x.leaf as number, prefund, value, at: x.at as number });
  }
  return out;
}
const encodeLedger = (list: PendingCharge[]): string =>
  JSON.stringify({ v: 1, items: list.map((p) => ({ hash: p.hash, epoch: p.epoch.toString(), leaf: p.leaf, prefund: p.prefund.toString(), value: p.value.toString(), at: p.at })) });

interface Session {
  dek: Uint8Array;
  head: Omit<Envelope, "data">;
  data: VaultData;
  leaves: LeafStore;
  macKey: Uint8Array;
  trees: Map<string, LmsTree>;
  synced: Set<string>;
}

const now = () => new Date().toISOString();
const eqHex = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const rootKey = (k: KeyRecord) => k.root.slice(2);

export { landedByLeaf };

/** R4-03: the leaf is ours only if exactly the hash this wallet bound (hex, no 0x) landed on it. */
export function landedIsOurs(landed: Set<string> | undefined, bound: string | undefined): boolean {
  if (!landed || landed.size !== 1 || !bound || !/^[0-9a-f]{64}$/.test(bound)) return false;
  return landed.has(bound);
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let retrySleep: (ms: number) => Promise<void> = sleep;
/** Lets tests replace the pre-sign retry delay so they don't wait in real time. Pass null to restore the real timer. */
export function setPreSignRetrySleep(fn: ((ms: number) => Promise<void>) | null): void { retrySleep = fn ?? sleep; }
// Pre-signing bundler cold-start errors (Render Free plan waking up: 502/503/504, a request timeout, or an unreachable
// endpoint). Never used for eth_sendUserOperation.
const COLD_START_BUNDLER_ERR = /^(?:eth_estimateUserOperationGas|pimlico_getUserOperationGasPrice): (?:HTTP 50[234]\b|.*did not answer before the timeout|could not reach the endpoint)/;
/** Waits before each cold-start retry: 8 retries spread over 64 s, long enough for a sleeping free-tier host to wake. */
const COLD_START_RETRY_DELAYS_MS = [2000, 4000, 6000, 8000, 10000, 10000, 12000, 12000];
const ESTIMATE_5XX_ERR = /^eth_estimateUserOperationGas: HTTP 5\d\d/;
async function retryPreSignBundler<T>(fn: () => Promise<T>, allow5xxRetry = false): Promise<T> {
  let coldRetries = 0;
  let serverErrorRetried = false;
  while (true) {
    try { return await fn(); }
    catch (e) {
      if (!(e instanceof CoreError) || e.code !== "BUNDLER") throw e;
      if (COLD_START_BUNDLER_ERR.test(e.message) && coldRetries < COLD_START_RETRY_DELAYS_MS.length) {
        await retrySleep(COLD_START_RETRY_DELAYS_MS[coldRetries++]);
        continue;
      }
      if (allow5xxRetry && ESTIMATE_5XX_ERR.test(e.message) && !COLD_START_BUNDLER_ERR.test(e.message) && !serverErrorRetried && coldRetries === 0) {
        serverErrorRetried = true;
        await retrySleep(750);
        continue;
      }
      throw e;
    }
  }
}

/** Uniform integer in [0, n) from the CSPRNG (rejection sampling, no modulo bias). */
function randomBelow(n: number): number {
  if (!Number.isInteger(n) || n <= 1) return 0;
  const lim = Math.floor(0x1_0000_0000 / n) * n;
  for (;;) {
    const b = randomBytes(4);
    const x = b[0] * 0x100_0000 + (b[1] << 16) + (b[2] << 8) + b[3];
    if (x < lim) return x % n;
  }
}

/** Random skip in [0, span), shrunk near the end so it does not push past the last ordinary leaf by itself. */
function randomSkip(span: number, base: number): number {
  return randomBelow(Math.min(span, Math.max(1, NORMAL_LEAVES - base + 1)));
}
type SendMode = "normal" | "propose" | "cancel" | "finalize";
/** E-05: the reviewed fee ceiling of one send. */
interface FeeCap { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
function feeCapOf(req: SendRequest): FeeCap | undefined {
  if (req.maxFeePerGasWei === undefined && req.maxPriorityFeePerGasWei === undefined) return undefined;
  const read = (v: bigint | string | number | undefined, what: string) => {
    if (v === undefined) return (1n << 256n) - 1n;
    let b: bigint;
    try { b = BigInt(v); } catch { return fail("INVALID_INPUT", what + " must be an integer"); }
    if (b <= 0n) fail("INVALID_INPUT", what + " must be positive");
    return b;
  };
  return { maxFeePerGas: read(req.maxFeePerGasWei, "maxFeePerGasWei"), maxPriorityFeePerGas: read(req.maxPriorityFeePerGasWei, "maxPriorityFeePerGasWei") };
}
/** R5: per-send censorship escalation state (submitAndWait). */
interface CensorState { since: bigint | null; polls: number; sincePoll: number; tried: Set<number>; selfTried: boolean; done: boolean; notes: string[] }

/** Highest used ordinary leaf (0..NORMAL_LEAVES-1), or -1. B-08: propose and cancel leaves are tracked by their own scans. */
function normalMaxUsed(usage: boolean[]): number {
  return usage.slice(0, NORMAL_LEAVES).lastIndexOf(true);
}

/**
 * D-05 / R4-06: a submit error proves the bundler refused the op only when it is a BundlerRejection (RpcBundlerClient:
 * an HTTP 200 ERC-4337 rejection), or, from another BundlerClient, an error carrying an AAxx validation reason that is
 * not marked BundlerUncertain.
 * Everything else (timeouts, transport errors, gateway 5xx or HTML pages, -32603, a different userOpHash) may have
 * been delivered, so the op is reported pending and stays charged.
 */
function submitRejected(e: unknown): boolean {
  if (e instanceof BundlerRejection) return true;
  return e instanceof Error && !(e instanceof BundlerUncertain) && AA_REASON.test(e.message);
}

/** R4-01 / C7: the bundler already holds this exact op in its mempool, so resending it is not a failure. */
const alreadyKnown = (e: unknown) => e instanceof Error && /already known|already in (the )?mempool/i.test(e.message);

const fee = (v: unknown, what: string): bigint => {
  if (typeof v === "bigint") return v;
  try { if (typeof v === "string" || typeof v === "number") return BigInt(v); } catch { /* fall through */ }
  return fail("ZERO_FEE", "bundler returned an invalid " + what + "; nothing was signed");
};

/**
 * Re-derive key roles once the chain-trusted key is known. Older keys can never sign again, so their seeds are
 * wiped. Keys of the following epoch keep their seed (newest is pending) so a rotation in flight can still land.
 */
function setStatuses(keys: KeyRecord[], active: KeyRecord): void {
  const following = keys.filter((k) => k !== active && k.seed && k.epoch === active.epoch + 1).sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt));
  for (const k of keys) {
    if (k === active) k.status = "active";
    else if (k === following[0]) k.status = "pending";
    else {
      k.status = "retired";
      // C-03: a key older than the active one keeps its seed until the new key is confirmed (eraseConfirmedRetirements).
      // Every other key that cannot sign again is wiped now, as before.
      if (!following.includes(k) && k.epoch >= active.epoch) { zeroize(k.seed); k.seed = null; }
    }
  }
}

/** C-03: what the wallet saw when it retired a key, kept in the encrypted vault until the seed is erased. */
interface RetirementHold { epoch: number; root: Hex; block: string | null; at: number }

export interface SubmissionRecord { address: string; userOpHash: Hex; leaf: number }
export interface SubmissionTracker { items: SubmissionRecord[]; listeners: ((s: SubmissionRecord) => Promise<void>)[] }

export class WalletCore {
  private submissionTracker: SubmissionTracker = { items: [], listeners: [] };
  private activityAddresses = new Map<string, string>();
  private readonly storage: StorageAdapter;
  private readonly chain: ChainReader;
  private readonly bundler: BundlerClient;
  private readonly kdf: KdfParams;
  private readonly margin: number;
  private readonly maxGasCostWei: bigint;
  private readonly maxRotationGasCostWei: bigint;
  private readonly receiptTimeoutMs: number;
  private readonly receiptPollMs: number;
  private readonly restoreSkipSpan: number;
  private readonly resyncJitterSpan: number;
  private readonly onKdfProgress?: KdfProgress;
  private readonly gasLimits: BundlerGasLimits;
  private selfBundler?: SelfBundler;
  /** True while selfBundler was attached by setSelfBundler: it is detached again on lock. */
  private sessionSelfBundler = false;
  private readonly censorshipBlocks: number;
  readonly chainId = QMS_TESTNET_CHAIN_ID;
  private s: Session | null = null;
  private chainChecked = false;
  private readonly reconcileOnUnlock: boolean;
  private lastReconcile: PendingReconcileReport[] | null = null;

  constructor(opts: WalletCoreOptions) {
    if (!opts?.storage) throw new WalletError("INVALID_INPUT", "a StorageAdapter is required");
    if (opts.chainId !== undefined && opts.chainId !== QMS_TESTNET_CHAIN_ID) throw new WalletError("INVALID_INPUT", "testnet only: chain id must be 19480");
    this.storage = opts.storage;
    this.chain = opts.chain ?? new RpcChainReader(opts.rpcUrl ?? DEFAULT_RPC_URL, opts.fetch, undefined, undefined, {}, { fallbackUrls: opts.rpcFallbackUrls, expectedChainId: QMS_TESTNET_CHAIN_ID });
    if (opts.bundlers?.length) this.bundler = opts.bundlers.length > 1 ? new FailoverBundler(opts.bundlers) : opts.bundlers[0];
    else if (opts.bundler) this.bundler = opts.bundler;
    else {
      const urls = [...new Set([opts.bundlerUrl ?? DEFAULT_BUNDLER_URL, ...(opts.bundlerUrls ?? []).filter((u) => typeof u === "string" && /^https?:\/\//i.test(u))])];
      const clients = urls.map((u) => new RpcBundlerClient(u, opts.fetch));
      this.bundler = clients.length > 1 ? new FailoverBundler(clients) : clients[0];
    }
    this.selfBundler = opts.selfBundler;
    this.censorshipBlocks = Math.max(1, Math.floor(opts.censorshipBlocks ?? 10));
    this.kdf = opts.kdf ?? KDF_DEFAULT;
    validateKdf(this.kdf);
    this.margin = Math.max(MIN_SAFETY_MARGIN, Math.floor(opts.safetyMargin ?? DEFAULT_SAFETY_MARGIN));
    this.maxGasCostWei = opts.maxGasCostWei ?? DEFAULT_MAX_GAS_COST_WEI;
    this.maxRotationGasCostWei = opts.maxRotationGasCostWei ?? DEFAULT_MAX_ROTATION_GAS_COST_WEI;
    const gl = { ...DEFAULT_BUNDLER_GAS_LIMITS, ...opts.bundlerGasLimits };
    if (typeof gl.maxGasPerOp !== "bigint" || gl.maxGasPerOp <= 0n || typeof gl.executorGasMultiplier !== "bigint" || gl.executorGasMultiplier < 100n) {
      throw new WalletError("INVALID_INPUT", "bundlerGasLimits: maxGasPerOp must be a positive bigint and executorGasMultiplier a bigint percent >= 100");
    }
    this.gasLimits = gl;
    this.receiptTimeoutMs = opts.receiptTimeoutMs ?? 180_000;
    this.receiptPollMs = opts.receiptPollMs ?? 3_000;
    const span = (v: number | undefined, d: number) => Math.max(0, Math.min(512, Math.floor(v ?? d)));
    this.restoreSkipSpan = span(opts.restoreSkipSpan, RESTORE_SKIP_SPAN);
    this.resyncJitterSpan = span(opts.resyncJitterSpan, RESYNC_JITTER_SPAN);
    this.onKdfProgress = opts.onKdfProgress;
    this.reconcileOnUnlock = opts.reconcileOnUnlock ?? true;
  }

  // ---------------------------------------------------------------- vault lifecycle

  async hasVault(): Promise<boolean> { return !!(await this.storage.get(STORAGE_KEYS.vault)); }

  /** pass is the daily wallet password (checkPassword); backups are sealed with the 12-word recovery phrase. */
  async createVault(pass: string): Promise<void> {
    const c = checkPassword(pass);
    if (!c.ok) fail("WEAK_PASSPHRASE", "password too weak: " + c.problems.join("; "));
    await withLock("vault", async () => {
      if (await this.storage.get(STORAGE_KEYS.vault)) fail("VAULT_EXISTS", "a vault already exists; it is never overwritten");
      await this.createVaultWith(pass, { v: 1, accounts: [], keysChangedAt: null, lastBackupAt: null, installId: bytesToHex(randomBytes(16)) });
    });
  }

  private async createVaultWith(pass: string, data: VaultData): Promise<void> {
    this.lock();
    const meta: EnvelopeMeta = { app: "qms-pq-wallet", chainId: this.chainId, writeCounter: 1, updatedAt: now() };
    const pt = encodeVault(data);
    try {
      const { envelope, dek } = await sealNew("qms-pq-vault", pass, pt, meta, this.kdf, this.onKdfProgress);
      const raw = serializeEnvelope(envelope);
      await this.storage.set(STORAGE_KEYS.vault, raw);
      if ((await this.storage.get(STORAGE_KEYS.vault)) !== raw) fail("CONCURRENT_WRITE", "vault write could not be confirmed");
      this.startSession(dek, envelope, data);
    } finally { zeroize(pt); }
  }

  async unlock(pass: string): Promise<void> {
    if (typeof pass !== "string") fail("INVALID_INPUT", "passphrase must be a string");
    const raw = await this.storage.get(STORAGE_KEYS.vault);
    if (!raw) fail("NO_VAULT", "no vault exists yet");
    this.lock();
    const { envelope, dek, plaintext } = await openWithPass(raw!, "qms-pq-vault", pass, this.onKdfProgress);
    try {
      if (envelope.meta.chainId !== this.chainId) fail("CORRUPTED", "vault belongs to another chain");
      this.startSession(dek, envelope, decodeVault(plaintext, { allowLeaves: false }));
    } catch (e) { zeroize(dek); throw e; } finally { zeroize(plaintext); }
    if (this.reconcileOnUnlock) {
      const session = this.s;
      void this.reconcileAllPendingSends().then((r) => { if (this.s === session) this.lastReconcile = r; }, () => undefined);
    }
  }

  /** R5-3: report of the background pending-send check started by the last unlock (null until it finishes). */
  lastPendingReconcile(): PendingReconcileReport[] | null { return this.lastReconcile; }

  private startSession(dek: Uint8Array, envelope: Envelope, data: VaultData): void {
    const { data: _d, ...head } = envelope;
    const macKey = hkdf(sha256, dek, new Uint8Array(0), utf8("qms-pq-leaf-mac/v1"), 32);
    this.s = { dek, head, data, macKey, leaves: new LeafStore(this.storage, macKey), trees: new Map(), synced: new Set() };
  }

  /** Wipes the DEK, every seed and every cached tree. Strings (e.g. the passphrase the caller holds) cannot be wiped by JS. */
  lock(): void {
    const s = this.s;
    this.s = null;
    this.lastReconcile = null;
    if (this.sessionSelfBundler) { this.selfBundler = undefined; this.sessionSelfBundler = false; }
    if (!s) return;
    zeroize(s.dek, s.macKey);
    for (const t of s.trees.values()) zeroize(t.nodes);
    s.trees.clear();
    s.synced.clear();
    s.leaves.close();
    wipeVault(s.data);
  }

  isLocked(): boolean { return this.s === null; }

  private session(): Session {
    if (!this.s) throw new WalletError("LOCKED", "wallet is locked");
    return this.s;
  }

  private async persistVault(): Promise<void> {
    const s = this.session();
    await withLock("vault", async () => {
      if (this.s !== s) fail("LOCKED", "wallet is locked");
      const head = { ...s.head, meta: { ...s.head.meta, writeCounter: s.head.meta.writeCounter + 1, updatedAt: now() } };
      const pt = encodeVault(s.data);
      try {
        const env = await sealData(head, s.dek, pt);
        const raw = serializeEnvelope(env);
        if (this.s !== s) fail("LOCKED", "wallet is locked");
        await this.storage.set(STORAGE_KEYS.vault, raw);
        if ((await this.storage.get(STORAGE_KEYS.vault)) !== raw) fail("CONCURRENT_WRITE", "vault write could not be confirmed");
        s.head = head;
      } finally { zeroize(pt); }
    });
  }

  // ---------------------------------------------------------------- accounts

  private acct(id: string): AccountRecord {
    const a = this.session().data.accounts.find((x) => x.id === id);
    if (!a) throw new WalletError("NOT_FOUND", "no account with id " + String(id));
    return a;
  }

  /** R5-1: this install's random id (generated once for vaults made before it existed; never part of a backup). */
  private async installId(): Promise<string> {
    const s = this.session();
    if (!s.data.installId) {
      s.data.installId = bytesToHex(randomBytes(16));
      await this.persistVault();
    }
    return s.data.installId;
  }

  private backupStale(): boolean {
    const d = this.session().data;
    return d.keysChangedAt !== null && (d.lastBackupAt === null || Date.parse(d.lastBackupAt) < Date.parse(d.keysChangedAt));
  }

  private info(a: AccountRecord): AccountInfo {
    const act = a.keys.find((k) => k.status === "active")!;
    return { id: a.id, label: a.label, address: a.address, epoch: act.epoch, createdAt: a.createdAt, pendingRotation: a.keys.some((k) => k.status === "pending"), backupStale: this.backupStale(), dailyLimitWei: BigInt(a.dailyLimit) };
  }

  listAccounts(): AccountInfo[] { return this.session().data.accounts.map((a) => this.info(a)); }

  getAddress(id: string): Address { return this.acct(id).address; }

  /** Encrypted sidecar (activity, known recipients): sealed under the vault key, never written in plaintext. */
  async putAppData(name: string, value: string): Promise<void> {
    const s = this.session();
    const n = appName(name);
    if (typeof value !== "string") fail("INVALID_INPUT", "app data must be a string");
    const raw = await sealAppData(s.dek, n, value);
    await withLock("app:" + n, () => this.storage.set(STORAGE_KEYS.app(n), raw));
  }

  /** null if nothing is stored. A record that fails authentication raises CORRUPTED. */
  async getAppData(name: string): Promise<string | null> {
    const s = this.session();
    const n = appName(name);
    const raw = await this.storage.get(STORAGE_KEYS.app(n));
    if (this.s !== s) fail("LOCKED", "wallet is locked");
    return raw ? openAppData(s.dek, n, raw) : null;
  }

  /**
   * Builds the signing tree of an account's active key now (CPU only: no chain reads, no writes), so its first send in
   * this session doesn't wait for it. Safe to call any time while unlocked; errors surface on the next real use.
   */
  prewarmKeys(id: string): void {
    const k = this.acct(id).keys.find((x) => x.status === "active");
    if (k?.seed) { try { this.tree(k); } catch { /* reported by the next send */ } }
  }

  // ---------------------------------------------------------------- recovery phrase

  /** Whether this vault holds a 12-word recovery phrase (sealed sidecar under the vault key, never in plaintext). */
  async hasRecoveryPhrase(): Promise<boolean> {
    this.session();
    return !!(await this.storage.get(STORAGE_KEYS.app(RECOVERY_RECORD)));
  }

  /** Generates and stores this vault's 12-word recovery phrase. Refuses if one exists (old backups depend on it). */
  async createRecoveryPhrase(): Promise<string> {
    const s = this.session();
    return withLock("app:" + RECOVERY_RECORD, async () => {
      if (await this.storage.get(STORAGE_KEYS.app(RECOVERY_RECORD))) fail("INVALID_INPUT", "this wallet already has a recovery phrase");
      // W1-01: lock() wipes s.dek in place; seal with a copy and refuse to write once the session is gone.
      if (this.s !== s) fail("LOCKED", "wallet is locked");
      const dek = s.dek.slice();
      const words = newRecoveryPhrase();
      try {
        const sealed = await sealAppData(dek, RECOVERY_RECORD, words);
        if (this.s !== s) fail("LOCKED", "wallet is locked");
        await this.storage.set(STORAGE_KEYS.app(RECOVERY_RECORD), sealed);
      } finally { zeroize(dek); }
      return words;
    });
  }

  private async storedRecoveryPhrase(): Promise<string | null> {
    const s = this.session();
    const raw = await this.storage.get(STORAGE_KEYS.app(RECOVERY_RECORD));
    if (!raw) return null;
    if (this.s !== s) fail("LOCKED", "wallet is locked");
    const p = normalizeRecoveryPhrase(await openAppData(s.dek, RECOVERY_RECORD, raw));
    if (!p) fail("CORRUPTED", "the stored recovery phrase is invalid");
    return p;
  }

  private async keepRecoveryPhrase(phrase: string): Promise<void> {
    const s = this.session();
    await withLock("app:" + RECOVERY_RECORD, async () => {
      if (await this.storage.get(STORAGE_KEYS.app(RECOVERY_RECORD))) return;
      // W1-01: never seal under a dek that lock() zeroized while this waited on storage.
      if (this.s !== s) fail("LOCKED", "wallet is locked");
      const dek = s.dek.slice();
      try {
        const sealed = await sealAppData(dek, RECOVERY_RECORD, phrase);
        if (this.s !== s) fail("LOCKED", "wallet is locked");
        await this.storage.set(STORAGE_KEYS.app(RECOVERY_RECORD), sealed);
      } finally { zeroize(dek); }
    });
  }

  /** The recovery phrase, only after the wallet password is checked again against the stored vault. */
  async revealRecoveryPhrase(password: string): Promise<string> {
    this.session();
    if (typeof password !== "string") fail("INVALID_INPUT", "password must be a string");
    const raw = await this.storage.get(STORAGE_KEYS.vault);
    if (!raw) fail("NO_VAULT", "no vault exists yet");
    const { dek, plaintext } = await openWithPass(raw!, "qms-pq-vault", password, this.onKdfProgress);
    zeroize(dek, plaintext);
    const p = await this.storedRecoveryPhrase();
    if (!p) fail("NOT_FOUND", "this wallet has no recovery phrase yet");
    return p!;
  }

  /** Labels live only inside the encrypted vault (and backups). */
  async renameAccount(id: string, label: string): Promise<AccountInfo> {
    const a = this.acct(id);
    const l = validLabel(label);
    if (l === a.label) return this.info(a);
    const prev = a.label;
    a.label = l;
    try { await this.persistVault(); } catch (e) { a.label = prev; throw e; }
    return this.info(a);
  }

  /**
   * Chain state the UI needs (deployment, daily limit, delayed rotation) without side effects: unlike planRotation
   * it never generates a key, never marks the backup stale and never writes.
   */
  async getAccountStatus(id: string): Promise<AccountStatus> {
    const a = this.acct(id);
    await this.checkChain();
    const [cs, chainTime] = await Promise.all([this.chain.accountState(a.address), this.chain.latestTimestamp()]);
    const active = a.keys.find((k) => k.status === "active")!;
    const held = (I: Hex | null, root: Hex | null) => a.keys.some((k) => k.seed && eqHex(k.root, root) && eqHex(k.I, I));
    let phase: RotationPhase = "not-proposed";
    if (cs.pending) {
      const ours = a.keys.some((k) => k.status === "pending" && k.seed && eqHex(k.root, cs.pending!.root) && eqHex(k.I, cs.pending!.I));
      phase = !ours ? (cs.pending.executeAfter === 0 ? "foreign-half-pending" : "foreign-pending")
        : cs.pending.executeAfter === 0 ? "half-pending" : chainTime >= cs.pending.executeAfter ? "ready" : "proposed";
    }
    let dailyLimitWei = BigInt(a.dailyLimit), remainingTodayWei = BigInt(a.dailyLimit);
    let pendingDailyLimit: { valueWei: bigint; executeAfter: number } | null = null;
    if (cs.deployed) {
      const si = await this.chain.spendInfo(a.address);
      dailyLimitWei = si.dailyLimit;
      remainingTodayWei = si.remainingToday;
      if (si.pendingExecuteAfter && si.pendingExecuteAfter > chainTime && si.pendingLimit !== undefined) {
        pendingDailyLimit = { valueWei: si.pendingLimit, executeAfter: si.pendingExecuteAfter };
      }
    }
    return {
      accountId: a.id, address: a.address, deployed: cs.deployed, epoch: cs.deployed ? Number(cs.epoch) : active.epoch,
      dailyLimitWei, remainingTodayWei, pendingDailyLimit, keyHeld: !cs.deployed || held(cs.I, cs.root),
      rotation: { phase, ...(cs.pending ? { executeAfter: cs.pending.executeAfter } : {}), chainTime },
    };
  }

  private newKey(epoch: number): { key: KeyRecord; tree: LmsTree } {
    const seed = randomBytes(32), I = randomBytes(16);
    const tree = buildTree(I, seed, WALLET_LMS, WALLET_LMOTS);
    const key: KeyRecord = { epoch, I: toHex(I), root: toHex(treeRoot(tree)), status: "active", createdAt: now(), seed };
    return { key, tree };
  }

  async createAccount(label: string, opts: CreateAccountOptions = {}): Promise<AccountInfo> {
    const s = this.session();
    const l = validLabel(label);
    let dailyLimit: bigint;
    try { dailyLimit = BigInt(opts.dailyLimitWei ?? DEFAULT_DAILY_LIMIT_WEI); } catch { return fail("INVALID_INPUT", "dailyLimitWei must be an integer"); }
    if (dailyLimit < 0n || dailyLimit >= 1n << 128n) fail("INVALID_INPUT", "dailyLimitWei out of uint128 range");
    const { key, tree } = this.newKey(0);
    const rec = opts.factoryVersion ? factoryByVersion(opts.factoryVersion) : newestDeployedFactory();
    const pinned = rec.address;
    if (pinned === null) fail("INVALID_INPUT", "the PQAccount v" + rec.version + " factory is not deployed yet; new accounts stay on the live factory until that deploy is reviewed");
    const factory = getAddress(pinned!);
    const address = predictAccountAddress(key.I, key.root, dailyLimit, 0n, factory);
    try {
      const onchain = await this.chain.factoryAddress(key.I, key.root, dailyLimit, 0n, factory);
      if (onchain !== address) fail("KEY_MISMATCH", "factory reports a different account address; refusing to create the account");
    } catch (e) { if (e instanceof CoreError && e.code === "KEY_MISMATCH") throw e; }
    await s.leaves.init(rootKey(key), 0);
    const a: AccountRecord = {
      id: bytesToHex(randomBytes(16)), label: l, address, factory, salt: "0", dailyLimit: dailyLimit.toString(),
      createdAt: now(), keys: [key],
    };
    s.data.accounts.push(a);
    s.data.keysChangedAt = now();
    s.trees.set(rootKey(key), tree);
    s.synced.add(rootKey(key));
    await this.persistVault();
    return this.info(a);
  }

  /**
   * The factory call that deploys the account (permissionless; the address commits to key and limit). Use it to
   * deploy from any funded EOA when the bundler cannot take the ~3.7M-gas deployment inside a UserOp.
   */
  deploymentCall(id: string): { to: Address; data: Hex; address: Address } {
    const a = this.acct(id);
    const k = a.keys.find((x) => x.epoch === 0)!;
    return { to: a.factory, address: a.address, data: encodeFunctionData({ abi: FACTORY_ABI, functionName: "createAccount", args: [k.I, k.root, BigInt(a.dailyLimit), BigInt(a.salt)] }) };
  }

  // ---------------------------------------------------------------- leaf state

  async getLeafStatus(id: string): Promise<LeafStatus> {
    const s = this.session();
    const a = this.acct(id);
    const k = a.keys.find((x) => x.status === "active")!;
    const l = await s.leaves.load(rootKey(k));
    const used = l.state?.next ?? 0;
    return {
      used, total: TOTAL_LEAVES, warn: used >= WARN_AT, urgent: used >= ROTATE_URGENT_AT, remaining: Math.max(0, NORMAL_LEAVES - used), normalLimit: NORMAL_LEAVES, reservedLeaves: RESERVED_LEAVES,
      mustRotate: used >= NORMAL_LEAVES, epoch: k.epoch, pendingRotation: a.keys.some((x) => x.status === "pending"),
      backupStale: this.backupStale(), state: l.status,
    };
  }

  /**
   * B-02: which on-chain leaves of the chain-trusted key this wallet did not sign. Never writes, never signs.
   * R4-03: a used leaf this wallet bound counts as ours only if the UserOp that landed on it carries the userOpHash
   * this wallet computed and bound (leaf state "signed" map); a different landed hash makes the leaf foreign.
   */
  /**
   * Attach (or, with null, detach) the self-bundle account after unlock, so an EOA kept sealed in the vault never has
   * to exist while the wallet is locked. A self-bundler attached here is detached again by lock(); one given to the
   * constructor stays until replaced.
   */
  setSelfBundler(b: SelfBundler | null): void {
    this.session();
    if (b !== null && (typeof b?.submit !== "function" || typeof b.address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(b.address))) fail("INVALID_INPUT", "self-bundler needs an address and a submit function");
    this.selfBundler = b ?? undefined;
    this.sessionSelfBundler = b !== null;
  }

  async getLeafUsage(id: string): Promise<LeafUsageReport> {
    const s = this.session();
    const a = this.acct(id);
    await this.checkChain();
    const cs = await this.chain.accountState(a.address);
    const k = !cs.deployed ? a.keys.find((x) => x.epoch === 0)
      : a.keys.find((x) => eqHex(x.root, cs.root) && eqHex(x.I, cs.I) && BigInt(x.epoch) === cs.epoch);
    if (!k) return fail("KEY_MISMATCH", "the account's on-chain key (epoch " + cs.epoch + ") is not one this wallet holds; every leaf it uses is foreign");
    const usage = await this.scanUsage(a.address, k.epoch);
    const l = await s.leaves.load(rootKey(k));
    // R5: leaf records that are missing or failed authentication cannot say which leaves are ours: unverified, not foreign.
    const signed = l.status === "ok" ? l.state.signed : null;
    const bound = new Set(Object.keys(l.state?.signed ?? {}).map(Number));
    const usedOnChain = usage.flatMap((u, q) => (u ? [q] : []));
    const att = await this.attribute(a.address, k.epoch, usedOnChain, signed, cs.deployed, cs.deployed ? cs.leavesUsed : undefined);
    if (l.status !== "ok") att.gaps.push("leaf records: " + l.detail);
    // Integration: complete evidence of foreign use (a used leaf whose event is not ours, wherever it sits) pauses
    // ordinary sends at once. Leaves the owner already acknowledged stay acknowledged.
    // R-04: a used slot with no EntryPoint event is not proof that someone else signed. Report it as unverified and do
    // not pause ordinary sends. A foreign flag still requires the event.
    if (att.foreign.length) {
      const proven = await this.provenLeafSet(a.address, k.epoch, att.foreign);
      const unproven = att.foreign.filter((q) => !proven.has(q));
      if (unproven.length) {
        att.foreign = att.foreign.filter((q) => proven.has(q));
        att.unverified = [...new Set([...att.unverified, ...unproven])].sort((x, y) => x - y);
        att.gaps.push("no transaction on chain shows key slot " + unproven.join(", ") + " used");
      }
    }
    if (att.foreign.length) {
      const acked = new Set((await this.readForeign(a.address, k.epoch)).acked);
      const fresh = att.foreign.filter((q) => !acked.has(q));
      if (fresh.length) await this.flagForeign(a.address, k.epoch, [], {}, fresh);
    }
    return {
      accountId: a.id, address: a.address, deployed: cs.deployed, epoch: k.epoch, localNext: l.state?.next ?? 0,
      usedOnChain, signedHere: [...bound].sort((x, y) => x - y), foreign: att.foreign, unverified: att.unverified, attributed: att.complete,
      alert: att.foreign.length ? "key-compromise" : att.unverified.length || att.gaps.length ? "unverified" : null,
      gaps: att.gaps, warnings: attributionWarnings(att),
    };
  }

  /**
   * R5: ours / foreign / unverified for used leaves of one key. The logs are read only when a leaf this wallet bound
   * needs checking by hash; a failed or incomplete read makes those leaves unverified, never ours and never foreign.
   */
  private async attribute(address: Address, epoch: number, usedOnChain: number[], signed: Record<number, string> | null, deployed: boolean,
    leavesUsed: number | undefined, subset = false): Promise<Attribution> {
    let landed: LandedUserOp[] | null = [];
    let landedError: string | undefined;
    if (deployed && signed && usedOnChain.some((q) => signed[q] !== undefined)) {
      if (!this.chain.landedUserOps) { landed = null; landedError = "this chain reader cannot read transaction logs"; }
      else {
        try {
          if (this.chain.crossCheckedLandedUserOps) {
            const x = await this.chain.crossCheckedLandedUserOps(address);
            landed = x.logs;
            // Endpoints that disagree cannot prove who used a leaf: attribution runs as if the logs were unreadable.
            if (x.disagreements.length) { landed = null; landedError = "RPCs disagree: " + x.disagreements.join("; "); }
          } else landed = await this.chain.landedUserOps(address);
        } catch (e) {
          landed = null;
          landedError = e instanceof LogScanError || e instanceof CoreError ? e.message : "log read failed";
        }
      }
    }
    return attributeLeaves({ epoch, usedOnChain, signed, landed, landedError, leavesUsed, subset });
  }

  /** Outside review: RPC disagreements seen by the cross-checked scans, per account and epoch (this session only). */
  private readonly rpcDisagreements = new Map<string, string[]>();

  private noteDisagreement(address: Address, epoch: number, why: string[]): void {
    if (!why.length) return;
    const k = address.toLowerCase() + ":" + epoch;
    this.rpcDisagreements.set(k, [...new Set([...(this.rpcDisagreements.get(k) ?? []), ...why])]);
  }

  /**
   * Outside review: leaf usage for scans that decide which leaves may be signed (sync, recovery, restore, rollback,
   * propose and cancel slot picks). With fallback RPCs configured, every endpoint is read and a leaf counts as used if
   * any says so; any disagreement is remembered and pauses ordinary sends as unverified.
   */
  private async scanUsageOf(address: Address, epoch: number, leaves: number[]): Promise<boolean[]> {
    if (!this.chain.crossCheckedLeafUsage) return this.chain.leafUsage(address, BigInt(epoch), leaves);
    const r = await this.chain.crossCheckedLeafUsage(address, BigInt(epoch), leaves);
    this.noteDisagreement(address, epoch, r.disagreements);
    return r.used;
  }

  /**
   * E-03: true only when every listed leaf is shown used by an EntryPoint UserOperationEvent of this account and key.
   * A reader that cannot give that evidence, or a failed read, proves nothing.
   */
  /** Leaves whose use an EntryPoint event shows. A missing or failed evidence read proves none of them. */
  private async provenLeafSet(address: Address, epoch: number, leaves: number[]): Promise<Set<number>> {
    if (!leaves.length || !this.chain.leafUseEvidence) return new Set();
    try {
      const ev = await this.chain.leafUseEvidence(address, BigInt(epoch), leaves);
      return new Set(leaves.filter((_, i) => typeof ev[i] === "string" && /^0x[0-9a-f]{64}$/.test(ev[i]!)));
    } catch (e) {
      if (e instanceof CoreError && e.code === "LOCKED") throw e;
      return new Set();
    }
  }

  private async usageProven(address: Address, epoch: number, leaves: number[]): Promise<boolean> {
    if (!leaves.length) return true;
    if (!this.chain.leafUseEvidence) return false;
    try {
      const ev = await this.chain.leafUseEvidence(address, BigInt(epoch), leaves);
      return ev.length === leaves.length && ev.every((h) => typeof h === "string" && /^0x[0-9a-f]{64}$/.test(h));
    } catch (e) {
      if (e instanceof CoreError && e.code === "LOCKED") throw e;
      return false;
    }
  }

  /**
   * R-01 / R-02: a restore or a leaf-record recovery may move the counter only when a large usage report is backed by
   * EntryPoint events. A small unproven report (8 slots or fewer) is still applied, as on the send path.
   */
  private async assertChainJumpProven(address: Address, epoch: number, usage: boolean[], next: number): Promise<void> {
    const maxUsed = normalMaxUsed(usage);
    if (maxUsed < next) return;
    if (maxUsed - next + 1 <= UNPROVEN_JUMP_LIMIT) return;
    const claimed = usage.flatMap((u, q) => (u && q >= next && q < NORMAL_LEAVES ? [q] : []));
    if (await this.usageProven(address, epoch, claimed)) return;
    fail("CHAIN_UNCONFIRMED", "the network reports key slots " + claimed[0] + "-" + claimed[claimed.length - 1] + " of this key as used, but no transaction on chain shows it. Nothing was changed. Try again later, or add a backup RPC in Settings.");
  }

  /**
   * E-03: before an ordinary send, a chain report that leaves at or above the counter were used must be backed by
   * events when acting on it would skip more than UNPROVEN_JUMP_LIMIT leaves. Otherwise nothing is signed and the
   * counter stays where it is. The pre-sign guard still refuses to sign any leaf the chain reports used.
   */
  private async assertUsageProven(a: AccountRecord, key: KeyRecord, next: number): Promise<void> {
    const usage = await this.scanUsage(a.address, key.epoch);
    const maxUsed = normalMaxUsed(usage);
    if (maxUsed < next) return;
    // Only the reported use itself counts: the safety margin and recovery gap added on top are not part of the claim.
    if (maxUsed - next + 1 <= UNPROVEN_JUMP_LIMIT) return;
    const claimed = usage.flatMap((u, q) => (u && q >= next && q < NORMAL_LEAVES ? [q] : []));
    if (await this.usageProven(a.address, key.epoch, claimed)) return;
    fail("CHAIN_UNCONFIRMED", "the network reports key slots " + claimed[0] + "-" + claimed[claimed.length - 1] + " of this key as used, but no transaction on chain shows it, so nothing was signed and no key slot was skipped. Try again later, or add a backup RPC in Settings. Do not use Recover from chain for this: it cannot prove those slots either.");
  }

  private async scanUsage(address: Address, epoch: number): Promise<boolean[]> {
    const all = Array.from({ length: TOTAL_LEAVES }, (_, q) => q);
    const used = await this.scanUsageOf(address, epoch, all);
    if (used.length !== TOTAL_LEAVES) fail("CHAIN", "incomplete leaf usage scan");
    return used;
  }

  private async scanMaxUsed(address: Address, epoch: number): Promise<number> {
    return (await this.scanUsage(address, epoch)).lastIndexOf(true);
  }

  /**
   * V2.2: a forward jump (margin, random skip) should not run past unused cancel-only leaves (1016..1023) above every
   * used leaf; land on the first such leaf instead. Never moves below maxUsed + 1, so no used leaf becomes signable
   * again. Cancels do not depend on this: once the counter reaches the cancel-only leaves, pickCancelLeaf also uses
   * free leaves below it (D-01).
   */
  private keepCancelLeaves(target: number, used: boolean[]): number {
    const maxUsed = used.lastIndexOf(true);
    for (let q = Math.max(CANCEL_ONLY_LEAVES_START, maxUsed + 1); q < TOTAL_LEAVES; q++) {
      if (!used[q]) return target > q ? q : target;
    }
    return target;
  }

  /**
   * Make local leaf state trustworthy before use. Lost or unclear state, and the first use of a key in each unlock
   * session, are checked against the EntryPoint; anything behind the chain jumps to highest-used + 1 + margin.
   */
  private async ensureLeafState(a: AccountRecord, k: KeyRecord, cs: AccountChainState): Promise<LeafState> {
    const s = this.session();
    const root = rootKey(k);
    const l = await s.leaves.load(root);
    if (l.status === "ok" && s.synced.has(root)) return l.state;
    // R5 review (HIGH-1): missing or unauthenticated records may have held bindings of propose or cancel-only leaves
    // whose ops have not landed; rebuilding them silently could sign such a leaf a second time. Fail closed.
    if (l.status !== "ok") {
      fail("LEAF_STATE", "this key's one-time-key records are " + l.status + " (" + l.detail + "); nothing was signed. Run recoverLeafState to rebuild them from this device's stored signed operations and the chain before signing again.");
    }
    const usage = await this.scanUsage(a.address, k.epoch);
    // B-08: only ordinary leaves say whether this device's ordinary-leaf state is behind. A used propose or cancel leaf
    // (ours, a sibling's or a thief's) must not push the counter past the remaining ordinary leaves: propose and
    // cancel leaves are picked by their own chain scan (pickProposeLeaf, pickCancelLeaf), not by the counter.
    const maxUsed = normalMaxUsed(usage);
    let target: number | null = null;
    // Unmined-signature gap: a rollback means local records were lost or replaced, so ops signed but not mined may be
    // invisible; skip RECOVERY_LEAF_GAP past the highest ordinary leaf seen.
    if (maxUsed >= l.state!.next) {
      target = Math.max(maxUsed + 1 + this.margin, this.highestOrdinarySeen(usage, l.state!.next, await this.storedBindings(root, k.epoch, a.address)) + 1 + RECOVERY_LEAF_GAP);
      // E-03: a large jump needs proof that those leaves were really used. Without it the state is left as it is, and
      // the next ordinary send refuses (assertUsageProven) instead of skipping most of the key on one RPC's word.
      const claimed = usage.flatMap((u, q) => (u && q >= l.state!.next && q < NORMAL_LEAVES ? [q] : []));
      if (maxUsed - l.state!.next + 1 > UNPROVEN_JUMP_LIMIT && !(await this.usageProven(a.address, k.epoch, claimed))) target = null;
    }
    if (target !== null) target = this.keepCancelLeaves(target + randomSkip(this.resyncJitterSpan, target), usage);
    // R5 review: every stored signed or write-ahead op binds its leaf, even if the journal lost that binding.
    const extra = this.unboundStored(await this.storedBindings(root, k.epoch, a.address), l.state!.signed);
    const st = target === null && !Object.keys(extra).length ? l.state! : await s.leaves.fastForward(root, k.epoch, target ?? 0, extra);
    // E-03: leaves whose reported use no event backs up are not flagged here; the next ordinary send refuses
    // (assertUsageProven) until the report is proven or withdrawn.
    const claimedNow = usage.flatMap((u, q) => (u && q >= l.state!.next && q < NORMAL_LEAVES ? [q] : []));
    const unproven = target === null && claimedNow.length > 0 && !(await this.usageProven(a.address, k.epoch, claimedNow));
    if (!unproven) await this.flagForeign(a.address, k.epoch, usage, st.signed);
    if (unproven) return st;
    s.synced.add(root);
    return st;
  }

  /** R5 review: leaf -> userOpHash (hex, no 0x) of every stored rotation op and unsettled ordinary op of one key. */
  private async storedBindings(root: string, epoch: number, sender: Address): Promise<Record<number, string>> {
    const out: Record<number, string> = {};
    const add = (q: number, h: string) => { out[q] = out[q] === undefined || out[q] === h ? h : CONFLICT; };
    for (const o of await loadRotationOps(this.storage, root)) if (o.epoch === epoch && eqHex(o.op.sender, sender)) add(o.leaf, o.hash.slice(2));
    for (const o of await loadPendingOps(this.storage, root)) if (o.epoch === epoch && eqHex(o.op.sender, sender)) add(o.leaf, o.hash.slice(2));
    return out;
  }

  /**
   * Highest ordinary leaf (0-1007) with evidence of use: used on chain, or bound in a leaf record, stored op or backup.
   * Counters are not evidence: a counter already moved by an earlier recovery's gap or margin, so counting it would
   * add the gap again on every repeated recovery.
   */
  private highestOrdinarySeen(usage: boolean[] | null, _next: number, bindings: Record<number, unknown> | Record<string, unknown>): number {
    let hi = usage ? normalMaxUsed(usage) : -1;
    for (const k of Object.keys(bindings)) { const q = Number(k); if (q < NORMAL_LEAVES) hi = Math.max(hi, q); }
    return hi;
  }

  /**
   * Unmined-signature gap for propose and cancel-only slots: after a recovery, a slot that is unused on chain and not
   * bound by any surviving record may still carry an op this or another device signed that never landed. It is blocked
   * (CONFLICT, never signable). A stored op keeps its slot, so it can still be resent unchanged.
   */
  /**
   * Only propose slots (1008-1015) are blocked: a forged proposal is the dangerous reuse. Cancel-only slots
   * (1016-1023) stay usable, because PQAccountV2.2/V2.3 accept nothing but cancelKeyRotation on them, so a reuse there
   * can at worst cancel a pending rotation, and the owner must always be able to cancel a thief's proposal.
   */
  private blockUnprovenSpecial(merge: Record<string, string>, usage: boolean[] | null, prior: Record<number, string>): number[] {
    const blocked: number[] = [];
    for (let q = NORMAL_LEAVES; q < CANCEL_ONLY_LEAVES_START; q++) {
      if (usage?.[q] || merge[q] !== undefined || prior[q] !== undefined) continue;
      merge[q] = UNPROVEN;
      blocked.push(q);
    }
    return blocked;
  }

  /** Bindings in extra that the journal lacks or contradicts (fastForward turns a contradiction into CONFLICT). */
  private unboundStored(extra: Record<number, string>, signed: Record<number, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, h] of Object.entries(extra)) if (signed[Number(k)] !== h && signed[Number(k)] !== CONFLICT) out[k] = h;
    return out;
  }

  /**
   * R5 review (HIGH-1): explicit recovery for a key whose leaf records are missing or failed authentication. Bindings
   * are rebuilt from every surviving source: the readable part of the records, stored rotation ops (signed and
   * write-ahead) and stored ordinary ops. The ordinary counter moves past every used ordinary leaf plus the margin.
   * A propose leaf that is unused on chain and not bound by any of those sources may still carry a proposal this device
   * signed that has not landed, so by default it is held back (UNPROVEN: a proposal uses it only when no provably free
   * propose leaf is left); keepUnprovenProposeLeaves leaves them free. Cancel-only leaves stay usable so a thief's proposal can always be
   * cancelled; they are picked in the per-install order and a collision there could only ever carry a cancel.
   */
  async recoverLeafState(id: string, opts: { keepUnprovenProposeLeaves?: boolean } = {}): Promise<{ accountId: string; keys: { epoch: number; next: number; rebound: number[]; blockedProposeLeaves: number[]; blockedCancelLeaves: number[]; skippedLeaves: number }[]; warning?: string }> {
    const a = this.acct(id);
    const s = this.session();
    return withLock("account:" + a.address, async () => {
      await this.checkChain();
      const out: { epoch: number; next: number; rebound: number[]; blockedProposeLeaves: number[]; blockedCancelLeaves: number[]; skippedLeaves: number }[] = [];
      for (const k of a.keys) {
        if (!k.seed || k.status === "retired") continue;
        const root = rootKey(k);
        const l = await s.leaves.load(root);
        if (l.status === "ok") continue;
        const usage = await this.scanUsage(a.address, k.epoch);
        // R-02: recovery must not jump the counter on a usage report that no event backs up.
        await this.assertChainJumpProven(a.address, k.epoch, usage, l.state?.next ?? 0);
        const stored = await this.storedBindings(root, k.epoch, a.address);
        const merge: Record<string, string> = { ...this.unboundStored(stored, l.state?.signed ?? {}) };
        let blocked: number[] = [];
        if (!opts.keepUnprovenProposeLeaves) blocked = this.blockUnprovenSpecial(merge, usage, { ...(l.state?.signed ?? {}), ...stored });
        else blocked = [];
        const hi = this.highestOrdinarySeen(usage, l.state?.next ?? 0, { ...(l.state?.signed ?? {}), ...stored });
        const base = Math.max(l.state?.next ?? 0, hi + 1 + RECOVERY_LEAF_GAP, normalMaxUsed(usage) + 1 + this.margin);
        const target = this.keepCancelLeaves(base + randomSkip(this.resyncJitterSpan, base), usage);
        const st = await s.leaves.fastForward(root, k.epoch, target, merge);
        await this.flagForeign(a.address, k.epoch, usage, st.signed);
        s.synced.add(root);
        out.push({ epoch: k.epoch, next: st.next, rebound: Object.keys(stored).map(Number).sort((x, y) => x - y),
          blockedProposeLeaves: blocked.filter((q) => q < CANCEL_ONLY_LEAVES_START), blockedCancelLeaves: blocked.filter((q) => q >= CANCEL_ONLY_LEAVES_START),
          skippedLeaves: Math.max(0, Math.min(st.next, NORMAL_LEAVES) - (hi + 1)) });
      }
      const skipped = out.reduce((n, x) => n + x.skippedLeaves, 0);
      const bp = out.reduce((n, x) => n + x.blockedProposeLeaves.length, 0), bc = out.reduce((n, x) => n + x.blockedCancelLeaves.length, 0);
      const parts = [skipped + " ordinary key slot(s) were skipped and will never be signed with, in case an operation signed before the records were lost never reached the chain."];
      if (bp || bc) parts.push(bp + " proposal slot(s) that may have been signed before the records were lost are held back (used only once no other proposal slot is free), and " + bc + " cancel-only slot(s) are blocked.");
      parts.push("Cancel-only slots (1016-1023) stay usable, so a pending proposal can always be cancelled from this device.");
      if (bp) parts.push("Key rotation stays possible: a held-back proposal slot can only carry a delayed, cancellable proposal.");
      return { accountId: a.id, keys: out, ...(out.length ? { warning: parts.join(" ") } : {}) };
    });
  }

  // ---------------------------------------------------------------- R5-1: foreign leaf use

  private async readForeign(address: Address, epoch: number): Promise<{ acked: number[]; flagged: number[]; unverified: number[] }> {
    const n = foreignRecordName(address, epoch);
    const raw = await this.storage.get(STORAGE_KEYS.app(n));
    const empty = { acked: [] as number[], flagged: [] as number[], unverified: [] as number[] };
    if (!raw) return empty;
    // A record that fails authentication loses its acknowledgements, never its flags: everything unexplained is
    // flagged again by the next check, so tampering or rollback can only make the wallet stricter.
    try {
      const j = JSON.parse(await openAppData(this.session().dek, n, raw)) as { v?: unknown; acked?: unknown; flagged?: unknown; unverified?: unknown };
      const ok = (x: unknown): x is number[] => Array.isArray(x) && x.every((q) => Number.isInteger(q) && q >= 0 && q < TOTAL_LEAVES);
      if (j?.v !== 1 || !ok(j.acked) || !ok(j.flagged) || (j.unverified !== undefined && !ok(j.unverified))) return empty;
      return { acked: j.acked, flagged: j.flagged, unverified: (j.unverified as number[] | undefined) ?? [] };
    } catch (e) {
      if (e instanceof CoreError && e.code === "LOCKED") throw e;
      return empty;
    }
  }

  private async writeForeign(address: Address, epoch: number, rec: { acked: number[]; flagged: number[]; unverified: number[] }): Promise<void> {
    const n = foreignRecordName(address, epoch);
    const sort = (x: Iterable<number>) => [...new Set(x)].sort((p, q) => p - q);
    await this.storage.set(STORAGE_KEYS.app(n), await sealAppData(this.session().dek, n, JSON.stringify({ v: 1, acked: sort(rec.acked), flagged: sort(rec.flagged), unverified: sort(rec.unverified) })));
  }

  /**
   * R5 review (LOW-7): records used leaves whose user could not be confirmed (unverified). They pause ordinary sends with
   * LEAF_UNVERIFIED (softer than FOREIGN_SIGNER) until recheckUnverified sees this wallet's own op on them, or the owner
   * acknowledges them.
   */
  private async markUnverified(address: Address, epoch: number, leaves: number[]): Promise<void> {
    if (!leaves.length) return;
    await withLock("foreign:" + address + ":" + epoch, async () => {
      const rec = await this.readForeign(address, epoch);
      const acked = new Set(rec.acked);
      for (const q of leaves) acked.delete(q);
      await this.writeForeign(address, epoch, { acked: [...acked], flagged: rec.flagged, unverified: [...rec.unverified, ...leaves] });
    });
  }

  /** Re-reads the logs for unverified leaves: this wallet's own op clears one, another op makes it foreign. */
  private async recheckUnverified(a: AccountRecord, key: KeyRecord, deployed: boolean): Promise<void> {
    const rec = await this.readForeign(a.address, key.epoch);
    const open = rec.unverified.filter((q) => !rec.acked.includes(q));
    if (!open.length) return;
    const l = await this.session().leaves.load(rootKey(key));
    if (l.status !== "ok") return;
    const att = await this.attribute(a.address, key.epoch, open, l.state.signed, deployed, undefined, true);
    if (!att.ours.length && !att.foreign.length) return;
    await withLock("foreign:" + a.address + ":" + key.epoch, async () => {
      const cur = await this.readForeign(a.address, key.epoch);
      const done = new Set([...att.ours, ...att.foreign]);
      await this.writeForeign(a.address, key.epoch, { acked: cur.acked, flagged: [...cur.flagged, ...att.foreign], unverified: cur.unverified.filter((q) => !done.has(q)) });
    });
  }

  /**
   * Flags every leaf used on chain (usage) that the leaf journal (signed) did not bind and the owner has not acknowledged,
   * plus any extra leaves (a bound leaf whose landed UserOp is someone else's). Returns the flagged set.
   */
  private async flagForeign(address: Address, epoch: number, usage: boolean[], signed: Record<number, string>, extra: number[] = []): Promise<number[]> {
    return withLock("foreign:" + address + ":" + epoch, async () => {
      const rec = await this.readForeign(address, epoch);
      const acked = new Set(rec.acked);
      const flagged = new Set(rec.flagged.filter((q) => !acked.has(q)));
      const before = flagged.size;
      usage.forEach((u, q) => { if (u && signed[q] === undefined && !acked.has(q)) flagged.add(q); });
      for (const q of extra) { flagged.add(q); acked.delete(q); }
      if (flagged.size !== before || extra.length) await this.writeForeign(address, epoch, { acked: [...acked], flagged: [...flagged], unverified: rec.unverified });
      return [...flagged].sort((p, q) => p - q);
    });
  }

  /** R5-1: unexplained on-chain uses of the account's chain-trusted key, flagged and acknowledged. Reads, never signs. */
  async getForeignLeafAlert(id: string): Promise<ForeignLeafAlert> {
    const a = this.acct(id);
    const { key, cs } = await this.reconcile(a);
    await this.recheckUnverified(a, key, cs.deployed).catch((e) => { if (e instanceof CoreError && e.code === "LOCKED") throw e; });
    const rpcWhy = await this.rpcDisagreementNow(a, key).catch((e) => { if (e instanceof CoreError && e.code === "LOCKED") throw e; return ["cross-check failed"]; });
    const rec = await this.readForeign(a.address, key.epoch);
    return { accountId: a.id, address: a.address, epoch: key.epoch, rpcDisagreement: rpcWhy, flagged: rec.flagged.filter((q) => !rec.acked.includes(q)), acknowledged: rec.acked, unverified: rec.unverified.filter((q) => !rec.acked.includes(q)) };
  }

  /**
   * R5-1: the owner confirms the flagged leaf uses were their own (for example an old device used after its last
   * backup, now wiped). Ordinary sends resume. Do not acknowledge leaves you cannot explain: rotate the key instead.
   * leaves limits the acknowledgement to those leaves; returns how many flags were cleared.
   */
  async acknowledgeForeignLeaves(id: string, leaves?: number[]): Promise<number> {
    {
      const a0 = this.acct(id);
      const { key } = await this.reconcile(a0);
      this.rpcDisagreements.delete(a0.address.toLowerCase() + ":" + key.epoch);
    }
    const a = this.acct(id);
    const { key } = await this.reconcile(a);
    return withLock("foreign:" + a.address + ":" + key.epoch, async () => {
      const rec = await this.readForeign(a.address, key.epoch);
      const pick = leaves ? new Set(leaves) : null;
      const clear = [...new Set([...rec.flagged, ...rec.unverified])].filter((q) => !rec.acked.includes(q) && (!pick || pick.has(q)));
      if (!clear.length) return 0;
      await this.writeForeign(a.address, key.epoch, { acked: [...rec.acked, ...clear], flagged: rec.flagged.filter((q) => !clear.includes(q)), unverified: rec.unverified.filter((q) => !clear.includes(q)) });
      return clear.length;
    });
  }

  /** Ordinary sends refuse while an unexplained leaf use is flagged: another signer may be about to use the same leaf. */
  /**
   * Outside review: re-runs the cross-checked scans for this key. Returns the disagreements still present; an empty
   * list clears the ones remembered earlier. Without fallback RPCs there is nothing to cross-check.
   */
  private async rpcDisagreementNow(a: AccountRecord, key: KeyRecord): Promise<string[]> {
    const k = a.address.toLowerCase() + ":" + key.epoch;
    if (!this.chain.crossCheckedLeafUsage) { this.rpcDisagreements.delete(k); return []; }
    const why: string[] = [];
    try {
      const u = await this.chain.crossCheckedLeafUsage(a.address, BigInt(key.epoch), Array.from({ length: TOTAL_LEAVES }, (_, q) => q));
      why.push(...u.disagreements);
      if (this.chain.crossCheckedLandedUserOps) why.push(...(await this.chain.crossCheckedLandedUserOps(a.address)).disagreements);
    } catch (e) {
      if (e instanceof CoreError && e.code === "LOCKED") throw e;
      why.push("the RPCs could not be cross-checked (" + (e instanceof Error ? e.message : String(e)) + ")");
    }
    if (why.length) this.rpcDisagreements.set(k, [...new Set(why)]); else this.rpcDisagreements.delete(k);
    return [...new Set(why)];
  }

  private rpcDisagreementFor(a: AccountRecord, epoch: number): string[] {
    return this.rpcDisagreements.get(a.address.toLowerCase() + ":" + epoch) ?? [];
  }

  private async assertNoForeign(a: AccountRecord, epoch: number): Promise<void> {
    const acctRec = this.acct(a.id);
    const keyRec = acctRec.keys.find((x) => x.epoch === epoch);
    if (keyRec && (await this.rpcDisagreementNow(acctRec, keyRec)).length) {
      fail("LEAF_UNVERIFIED", "The RPCs disagree about this account's key use (" + this.rpcDisagreementFor(acctRec, epoch).join("; ") + "). One of them may be dropping logs or lagging, so ordinary sends are paused and nothing was signed. Try again later, or acknowledge it with acknowledgeForeignLeaves if you checked it yourself.");
    }
    const rec = await this.readForeign(a.address, epoch);
    const open = rec.flagged.filter((q) => !rec.acked.includes(q));
    if (open.length) {
      fail("FOREIGN_SIGNER", FOREIGN_WARNING(open) + " Ordinary sends are paused so two signers cannot reuse a one-time leaf; nothing was signed. " +
        "If that was another device of yours, stop using it (wipe it), then acknowledge with acknowledgeForeignLeaves. If not, rotate the key now (executeRotation / cancelRotation stay available).");
    }
    const unv = rec.unverified.filter((q) => !rec.acked.includes(q));
    if (unv.length) {
      fail("LEAF_UNVERIFIED", "Couldn't verify who used key slot " + unv.join(", ") + ". This is not proof of a problem, but it is not confirmed safe either, so ordinary sends are paused and nothing was signed. " +
        "Check again later or add another RPC (reconcilePendingSends / getForeignLeafAlert re-check it); if you know it was your own send, acknowledge it with acknowledgeForeignLeaves.");
    }
  }

  /**
   * D-01: the cancel-only leaf for a cancel once the counter has reached 1016. A leaf in 1016..1023 that is unused on
   * chain and not bound to any message by this wallet, even below the counter: a thief that spent 1023 must
   * not leave the owner unable to cancel after a resync or restore jumped the counter past 1024. Such a leaf can only
   * ever carry a cancel, so a skipped one is safe to use.
   */
  private async pickCancelLeaf(address: Address, epoch: number, st: LeafState): Promise<number> {
    const qs = Array.from({ length: CANCEL_ONLY_LEAVES }, (_, i) => CANCEL_ONLY_LEAVES_START + i);
    const used = await this.scanUsageOf(address, epoch, qs);
    if (used.length !== qs.length) fail("CHAIN", "incomplete leaf usage reply");
    const stored = await this.storedBindings(st.root, epoch, address);
    const free = qs.filter((x, i) => !used[i] && st.signed[x] === undefined && stored[x] === undefined);
    if (!free.length) fail("KEYS_EXHAUSTED", "every cancel-only leaf (1016-1023) of this key is used on chain or already signed by this wallet; nothing was signed");
    return this.orderedPick(free, st.root);
  }

  /**
   * R5-1 (R4-09) and R5 review: each install walks free propose and cancel-only leaves in its own fixed order (HMAC of
   * its install id), so two installs holding the same key start on different leaves. The first choice of every known
   * peer install (the device a backup came from) is skipped while another leaf is free, because that is the leaf the
   * peer most likely signed for an op that has not landed.
   */
  private async orderedPick(free: number[], root: string): Promise<number> {
    const order = (id: string) => [...free].sort((x, y) => {
      const rx = bytesToHex(hmac(sha256, hexToBytes(id), utf8(root + ":" + x))), ry = bytesToHex(hmac(sha256, hexToBytes(id), utf8(root + ":" + y)));
      return rx < ry ? -1 : 1;
    });
    const avoid = new Set((this.session().data.peers ?? []).map((p) => order(p)[0]));
    const mine = order(await this.installId());
    return mine.find((x) => !avoid.has(x)) ?? mine[0];
  }

  /**
   * B-08: the propose leaf for a proposal. Any leaf in 1008..1015 that is unused on chain and not bound to a message by
   * this wallet, even below the counter (a resync, restore or the owner's own cancel may have moved the counter past
   * it). The contract accepts only propose or cancel on these leaves, so a skipped one is safe to use; refusing it
   * could leave the key unable to ever rotate. In order at or above the counter, else at random (R4-09 style).
   */
  private async pickProposeLeaf(address: Address, epoch: number, st: LeafState): Promise<number> {
    const qs = Array.from({ length: PROPOSE_LEAVES }, (_, i) => NORMAL_LEAVES + i);
    const used = await this.scanUsageOf(address, epoch, qs);
    if (used.length !== qs.length) fail("CHAIN", "incomplete leaf usage reply");
    const stored = await this.storedBindings(st.root, epoch, address);
    const free = qs.filter((x, i) => !used[i] && st.signed[x] === undefined && stored[x] === undefined);
    if (free.length) return this.orderedPick(free, st.root);
    // Rotation fix: after a restore or recovery the unproven slots are held back, not dead. With no provably free slot
    // left, use a held-back one (UNPROVEN), then one marked CONFLICT by older builds' restore, never one with a stored op
    // or one used on chain. Such a slot can only carry a proposal or cancel; the 48 h delay and the cancel-only slots
    // (1016-1023) keep a colliding proposal harmless, while refusing would leave the key unable to ever rotate.
    for (const mark of [UNPROVEN, CONFLICT]) {
      const held = qs.filter((x, i) => !used[i] && st.signed[x] === mark && stored[x] === undefined);
      if (held.length) return this.orderedPick(held, st.root);
    }
    return fail("KEYS_EXHAUSTED", "all 8 proposal slots (1008-1015) of this key are used on chain or already signed by this wallet; this key cannot propose a rotation any more. Move funds to a new account while ordinary leaves remain");
  }

  /** Cap for ordinary sends: the lower of this wallet's and the account's gasCostCap. */
  private normalCapWei(cs: AccountChainState): bigint {
    return cs.gasCostCapWei !== null && cs.gasCostCapWei < this.maxGasCostWei ? cs.gasCostCapWei : this.maxGasCostWei;
  }

  /**
   * R5 gas: cap for propose, cancel and finalize. The lower of this wallet's rotation cap and what the account accepts
   * for them: rotationGasCostCapGwei on V2.3, its normal gasCostCapGwei on V2.2 (or when that read failed), and the
   * contract default 0.01 QMS while undeployed.
   */
  private rotationCapWei(cs: AccountChainState): bigint {
    const onChain = !cs.deployed || cs.gasCostCapWei === null ? DEFAULT_MAX_GAS_COST_WEI : (cs.rotationGasCostCapWei ?? cs.gasCostCapWei);
    return onChain < this.maxRotationGasCostWei ? onChain : this.maxRotationGasCostWei;
  }

  /**
   * R5 gas: what the review screen shows about fee caps. Ordinary sends are held to normalCapWei; propose, cancel and
   * finalize to rotationCapWei. The *MaxFeePerGas fields are the highest fee at which a fixed-gas cancel or propose
   * still fits that cap. Read-only; signs nothing.
   */
  async getGasCaps(id: string): Promise<GasCaps> {
    const a = this.acct(id);
    await this.checkChain();
    const cs = await this.chain.accountState(a.address);
    const normalCapWei = this.normalCapWei(cs), rotationCapWei = this.rotationCapWei(cs);
    const cancelLimits = defaultGas("cancel"), proposeLimits = defaultGas("propose");
    const cancelGas = cancelLimits.verificationGasLimit + cancelLimits.callGasLimit + cancelLimits.preVerificationGas;
    const proposeGas = proposeLimits.verificationGasLimit + proposeLimits.callGasLimit + proposeLimits.preVerificationGas;
    return {
      normalCapWei, rotationCapWei, onChainRotationCap: cs.rotationGasCostCapWei !== null && cs.rotationGasCostCapWei !== undefined,
      cancelGas, proposeGas, cancelMaxFeePerGas: rotationCapWei / cancelGas, proposeMaxFeePerGas: rotationCapWei / proposeGas,
    };
  }

  // ---------------------------------------------------------------- key / chain reconciliation

  private async checkChain(): Promise<void> {
    if (this.chainChecked) return;
    const id = await this.chain.chainId();
    if (id !== this.chainId) fail("CHAIN", "RPC is on chain " + id + ", expected QMS Testnet 2 (19480)");
    this.chainChecked = true;
  }

  /** The key the chain currently trusts. Promotes a pending key if a rotation landed (e.g. before a crash). */
  private async reconcile(a: AccountRecord): Promise<{ key: KeyRecord; cs: AccountChainState }> {
    await this.checkChain();
    const cs = await this.chain.accountState(a.address);
    const active = a.keys.find((k) => k.status === "active")!;
    if (!cs.deployed) {
      if (active.epoch !== 0) fail("KEY_MISMATCH", "account is not deployed but the wallet's active key is not its initial key");
      return { key: active, cs };
    }
    if (eqHex(cs.root, active.root) && eqHex(cs.I, active.I) && cs.epoch === BigInt(active.epoch)) {
      await this.eraseConfirmedRetirements(a, cs);
      return { key: active, cs };
    }
    const next = a.keys.find((k) => k.seed && eqHex(cs.root, k.root) && eqHex(cs.I, k.I) && cs.epoch === BigInt(k.epoch));
    if (next && next.epoch > active.epoch) {
      // C-03: act on the new key (the chain accepts nothing else), but keep the old key's seed until the change is
      // confirmed, so one false or reorganised answer cannot erase the key the chain still trusts.
      const held = a.keys.filter((k) => k.seed && k.epoch < next.epoch);
      setStatuses(a.keys, next);
      for (const k of a.keys) if (!k.seed) { const t = this.session().trees.get(rootKey(k)); if (t) { zeroize(t.nodes); this.session().trees.delete(rootKey(k)); } }
      const block = this.chain.blockNumber ? await this.chain.blockNumber().then((b) => b.toString(), () => null) : null;
      const seenAt = await this.chain.latestTimestamp().catch(() => Math.floor(Date.now() / 1000));
      const addr = a.address.toLowerCase();
      const list = (this.session().data.retirements ??= {});
      const keep = (list[addr] ?? []).filter((h) => !held.some((k) => k.epoch === h.epoch && eqHex(k.root, h.root)));
      list[addr] = [...keep, ...held.map((k) => ({ epoch: k.epoch, root: k.root, block, at: seenAt }))];
      await this.persistVault();
      return { key: next, cs };
    }
    if (next && next.status === "retired" && next.epoch < active.epoch) {
      // C-03: the chain trusts an older key again (a reorganised or false earlier answer). Its seed was kept, so go back.
      setStatuses(a.keys, next);
      const list = this.session().data.retirements?.[a.address.toLowerCase()];
      if (list) this.session().data.retirements![a.address.toLowerCase()] = list.filter((h) => h.epoch >= next.epoch);
      await this.persistVault();
      return { key: next, cs };
    }
    return fail("KEY_MISMATCH", "the account's on-chain key (epoch " + cs.epoch + ") is not one this wallet holds; refusing to sign");
  }

  /**
   * C-03: erase the seeds of retired keys once the active key has been the chain's key for RETIRE_CONFIRM_BLOCKS blocks
   * (RETIRE_CONFIRM_BLOCKS_SINGLE_RPC without a fallback RPC) and, with fallback RPCs, every one of them shows the same
   * key. Until then the seeds stay, sealed in the vault, so a reorg or a false answer can be undone. Never throws for a
   * failed read: an unconfirmed retirement simply waits.
   */
  private async eraseConfirmedRetirements(a: AccountRecord, cs: AccountChainState): Promise<void> {
    const s = this.session();
    const addr = a.address.toLowerCase();
    const held = a.keys.filter((k) => k.status === "retired" && k.seed && k.epoch < (a.keys.find((x) => x.status === "active")?.epoch ?? 0));
    if (!held.length) { if (s.data.retirements?.[addr]) { delete s.data.retirements[addr]; await this.persistVault(); } return; }
    const list = (s.data.retirements ??= {});
    let holds = list[addr] ?? [];
    const head = this.chain.blockNumber ? await this.chain.blockNumber().catch(() => null) : null;
    const chainTime = await this.chain.latestTimestamp().catch(() => null);
    // A vault from before this record existed, or a hold lost some other way: start the wait now.
    const missing = held.filter((k) => !holds.some((h) => h.epoch === k.epoch && eqHex(h.root, k.root)));
    if (missing.length) {
      holds = [...holds, ...missing.map((k) => ({ epoch: k.epoch, root: k.root, block: head === null ? null : head.toString(), at: chainTime ?? Math.floor(Date.now() / 1000) }))];
      list[addr] = holds;
      await this.persistVault();
      return;
    }
    // R-03: the extension's reader always has crossCheckedAccountState. With no fallback RPC it returns one answer
    // (checked === 1). That is the single-RPC case: the longer wait, then a second agreeing read. The short wait and
    // the cross-check apply only when a second RPC actually answered.
    const cross = this.chain.crossCheckedAccountState ? await this.chain.crossCheckedAccountState(a.address).catch(() => null) : null;
    const multi = !!cross && cross.checked >= 2;
    const need = BigInt(multi ? RETIRE_CONFIRM_BLOCKS : RETIRE_CONFIRM_BLOCKS_SINGLE_RPC);
    // Depth in blocks when the reader reports the head; otherwise the chain clock must have moved as far (QMS Testnet 2
    // blocks take about 1-2 s, so one second per block is the shorter, conservative reading of the same wait).
    const ripe = held.filter((k) => {
      const h = holds.find((x) => x.epoch === k.epoch && eqHex(x.root, k.root))!;
      if (head !== null && h.block !== null) return head - BigInt(h.block) >= need;
      return chainTime !== null && BigInt(chainTime - h.at) >= need;
    });
    if (!ripe.length) return;
    if (multi) {
      if (!cross || cross.disagreements.length) return;
      if (!cross.states.every((st) => st.deployed && st.epoch === cs.epoch && eqHex(st.root, cs.root) && eqHex(st.I, cs.I))) return;
    } else {
      // One RPC: read again and require the same answer before erasing anything.
      const again = await this.chain.accountState(a.address).catch(() => null);
      if (!again || !again.deployed || again.epoch !== cs.epoch || !eqHex(again.root, cs.root)) return;
    }
    for (const k of ripe) {
      zeroize(k.seed); k.seed = null;
      const t = s.trees.get(rootKey(k)); if (t) { zeroize(t.nodes); s.trees.delete(rootKey(k)); }
    }
    const left = holds.filter((h) => !ripe.some((k) => k.epoch === h.epoch && eqHex(k.root, h.root)));
    if (left.length) list[addr] = left; else delete list[addr];
    await this.persistVault();
  }

  private tree(k: KeyRecord): LmsTree {
    const s = this.session();
    const root = rootKey(k);
    let t = s.trees.get(root);
    if (!t) {
      if (!k.seed) fail("KEY_MISMATCH", "key material is not available");
      t = buildTree(hexToBytes(k.I.slice(2)), k.seed!, WALLET_LMS, WALLET_LMOTS);
      if (!ctEqual(treeRoot(t), hexToBytes(root))) { zeroize(t.nodes); fail("CORRUPTED", "stored seed does not reproduce the key's root"); }
      s.trees.set(root, t);
    }
    return t;
  }

  /** The only place a signature is made: the leaf must already be durably bound to exactly this message. */
  private async signBound(k: KeyRecord, q: number, msg: Uint8Array): Promise<Uint8Array> {
    const s = this.session();
    await s.leaves.assertBound(rootKey(k), q, bytesToHex(msg));
    if (!k.seed) fail("KEY_MISMATCH", "key material is not available");
    const I = hexToBytes(k.I.slice(2));
    const sig = lmsSignAt(I, k.seed!, this.tree(k), q, msg, WALLET_LMS, WALLET_LMOTS, SIGN_GRIND);
    if (!lmsVerify({ lmsType: WALLET_LMS.type, lmotsType: WALLET_LMOTS.type, I, root: hexToBytes(k.root.slice(2)) }, msg, sig)) {
      fail("CORRUPTED", "self-check failed: signature does not verify");
    }
    return sig;
  }

  /**
   * R4-11: adopt a rotation of this wallet that landed without a receipt reaching it (finalize-pending). Runs the same
   * reconciliation as signing: if the chain trusts a later key this wallet holds, that key becomes active and the old
   * one is retired. If the chain trusts a key this wallet does not hold, nothing changes and false is returned.
   * Never creates keys, signs or sends.
   */
  async syncRotation(id: string): Promise<boolean> {
    const a = this.acct(id);
    return withLock("account:" + a.address, async () => {
      const before = a.keys.find((k) => k.status === "active")!;
      try {
        const { key } = await this.reconcile(a);
        return key !== before;
      } catch (e) {
        if ((e as { code?: string })?.code === "KEY_MISMATCH") return false;
        throw e;
      }
    });
  }

  // ---------------------------------------------------------------- sending

  /** Signs and sends one call from the account, then waits for the receipt (status "pending" if it times out). */
  async buildAndSend(req: SendRequest): Promise<SendResult> {
    const { a, callData, to, value } = this.validateCall(req);
    return this.sendCall(a, callData, "normal", { to, value }, false, feeCapOf(req));
  }

  /**
   * Changes the account's on-chain daily spending limit via a UserOp. Lowering takes effect immediately (and cancels
   * any pending increase); raising schedules an increase after the contract's 48-hour security delay.
   */
  async setDailyLimit(accountId: string, newLimitWei: bigint | string | number): Promise<SendResult> {
    this.session();
    let limit: bigint;
    try { limit = BigInt(newLimitWei); } catch { return fail("INVALID_INPUT", "dailyLimitWei must be an integer"); }
    if (limit < 0n || limit >= 1n << 128n) fail("INVALID_INPUT", "dailyLimitWei out of uint128 range");
    const a = this.acct(accountId);
    const cs = await this.chain.accountState(a.address);
    if (!cs.deployed) fail("INVALID_INPUT", "this account is not deployed yet; its initial daily limit is built into its address. Deploy it first, then change the daily limit on chain.");
    const callData = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "setDailyLimit", args: [limit] });
    return this.sendCall(a, callData, "normal");
  }

  /** Cancels a pending on-chain daily-limit increase. */
  async cancelDailyLimitIncrease(accountId: string): Promise<SendResult> {
    this.session();
    const a = this.acct(accountId);
    const cs = await this.chain.accountState(a.address);
    if (!cs.deployed) fail("INVALID_INPUT", "this account is not deployed yet");
    const callData = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "cancelDailyLimitIncrease" });
    return this.sendCall(a, callData, "normal");
  }

  private policyTarget(value: string, what: string): Address {
    if (typeof value !== "string" || !isAddress(value, { strict: false })) fail("INVALID_INPUT", `${what} must be an address`);
    const addr = getAddress(value);
    if (/^0x0{40}$/.test(addr)) fail("INVALID_INPUT", `${what} must not be the zero address`);
    return addr;
  }

  private async deployedAccount(accountId: string): Promise<AccountRecord> {
    const a = this.acct(accountId);
    const cs = await this.chain.accountState(a.address);
    if (!cs.deployed) fail("INVALID_INPUT", "this account is not deployed yet; deploy it first (send from it), then change its spending policy on chain");
    return a;
  }

  /**
   * PQAccountV2.4: sets the per-token ERC-20 daily outflow cap (token base units) via a UserOp from the account itself.
   * The default cap is 0, so token transfers and approvals are refused until a cap is set. Lowering is immediate and drops
   * a pending raise of the same token; raising schedules the new cap after the security delay.
   */
  async setTokenDailyLimit(accountId: string, token: string, newLimit: bigint | string | number): Promise<SendResult> {
    this.session();
    const t = this.policyTarget(token, "token");
    let limit: bigint;
    try { limit = BigInt(newLimit); } catch { return fail("INVALID_INPUT", "token daily limit must be an integer"); }
    if (limit < 0n || limit >= 1n << 256n) fail("INVALID_INPUT", "token daily limit out of uint256 range");
    const a = await this.deployedAccount(accountId);
    const callData = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "setTokenDailyLimit", args: [t, limit] });
    return this.sendCall(a, callData, "normal");
  }

  /** Cancels a pending per-token daily-limit increase. */
  async cancelTokenDailyLimitIncrease(accountId: string, token: string): Promise<SendResult> {
    this.session();
    const t = this.policyTarget(token, "token");
    const a = await this.deployedAccount(accountId);
    const callData = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "cancelTokenDailyLimitIncrease", args: [t] });
    return this.sendCall(a, callData, "normal");
  }

  /**
   * Adds or removes an allowlist entry. Allowlisted recipients and spenders bypass the daily caps. Adding takes effect
   * after the security delay; removing an entry (or a pending add) is immediate.
   */
  async setAllowlisted(accountId: string, target: string, allowed: boolean): Promise<SendResult> {
    this.session();
    const t = this.policyTarget(target, "target");
    if (typeof allowed !== "boolean") fail("INVALID_INPUT", "allowed must be true or false");
    const a = await this.deployedAccount(accountId);
    const callData = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "setAllowlisted", args: [t, allowed] });
    return this.sendCall(a, callData, "normal");
  }

  /**
   * Everything up to (not including) leaf reservation: key reconciliation, leaf sync, daily-limit pre-check,
   * gas estimation and caps. V2.2 leaf classes: normal = execute(...) on leaves < 1008; propose = whole callData
   * proposeKeyRotation on a free leaf of 1008..1015 (B-08: picked by chain scan, the counter does not move); cancel = whole
   * callData cancelKeyRotation on the next ordinary leaf, or a cancel-only leaf once none is left; finalize = finalizeKeyRotation signed by the pending key.
   */
  private async prepare(a: AccountRecord, callData: Hex, mode: SendMode, spend?: { to: Address; value: bigint }) {
    const { key: active, cs } = await this.reconcile(a);
    let key = active;
    if (mode === "finalize") {
      const p = a.keys.find((k) => k.status === "pending");
      if (!p || !cs.deployed || !cs.pending || !eqHex(cs.pending.root, p.root)) fail("KEY_MISMATCH", "the pending key on chain is not this wallet's pending key");
      key = p!;
      // C-09: v2.4 accepts one included finalize per proposal. A failed included finalize blocks retries.
      if (accountVersionOf(a.factory) === "2.4") {
        const tried = await this.readFinalizeTried(a.address);
        if (tried) fail("INVALID_INPUT", "this finalize already ran and failed, so v2.4 will not accept another try on the same proposal. Cancel the rotation, then propose again. Nothing was signed.");
      }
    }
    // V2.3 caps each gas field of a rotation op. A proposal from an undeployed account would carry the ~4.5M
    // deployment verification gas, far above the 600k ceiling, so it can never land: deploy first.
    if (mode === "propose" && !cs.deployed) fail("INVALID_INPUT", "this account is not deployed yet, and PQAccountV2.3 rejects a rotation proposal bundled with deployment; deploy the account first (send from it, or use deploymentCall from any funded account), then rotate. Nothing was signed.");
    const st = await this.ensureLeafState(a, key, cs);
    // C-12: v2.4 finalize must use a leaf below 1008. v2.2 still allows the full 1024.
    const finalizeLimit = mode === "finalize" && accountVersionOf(a.factory) === "2.4" ? NORMAL_LEAVES : TOTAL_LEAVES;
    const limit = mode === "normal" ? NORMAL_LEAVES : mode === "propose" ? CANCEL_ONLY_LEAVES_START : mode === "finalize" ? finalizeLimit : TOTAL_LEAVES;
    // B-08: once the ordinary leaves are gone, a cancel takes a cancel-only leaf (1016..1023) rather than a propose leaf,
    // so cancels never eat into the 8 proposals; the contract's counting argument (cancels <= proposals <= 8) still
    // leaves a cancel-only leaf free while anything is pending.
    const cancelOnly = mode === "cancel" && st.next >= NORMAL_LEAVES;
    const cancelLeaf = cancelOnly ? await this.pickCancelLeaf(a.address, key.epoch, st) : null;
    const proposeLeaf = mode === "propose" ? await this.pickProposeLeaf(a.address, key.epoch, st) : null;
    if (!cancelOnly && mode !== "propose" && st.next >= limit) {
      fail("KEYS_EXHAUSTED", mode === "normal" ? "all 1008 ordinary leaves are used; only key rotation is possible now (executeRotation)"
        : mode === "finalize" && accountVersionOf(a.factory) === "2.4" ? "this v2.4 key has no ordinary leaf left for finalize (limit 1008). Cancel the rotation and prepare a fresh key. Nothing was signed."
        : "no leaves left on this key");
    }
    if (mode === "normal" && spend && cs.deployed && spend.value > 0n && spend.to !== a.address) {
      const room = await this.chain.spendRoom(a.address, spend.to);
      // W4: sends this wallet signed that may still land are not in remainingToday yet; count their value too.
      let pendValue = 0n;
      // Read-only on purpose: settling here would flag foreign leaf use before assertNoForeign runs (see W4 report).
      if (!room.allowlisted) for (const pc of await this.readPending(a.address)) {
        if (cs.epoch !== undefined && pc.epoch < cs.epoch) continue;
        const [used] = await this.chain.leafUsage(a.address, pc.epoch, [pc.leaf]);
        if (!used) pendValue += pc.value;
      }
      if (!room.allowlisted && spend.value + pendValue > room.remainingToday) fail("DAILY_LIMIT", "value exceeds today's remaining limit of " + room.remainingToday + " wei" + (pendValue > 0n ? " (" + pendValue + " wei of sends still pending)" : "") + "; nothing was signed");
    }
    const epoch = BigInt(key.epoch);
    const initial = a.keys.find((k) => k.epoch === 0)!;
    const deploy = !cs.deployed;
    const price = await retryPreSignBundler(() => this.bundler.gasPrice());
    // PQAccountV2.1 rejects maxFeePerGas == 0 without a paymaster, and a later deployment may reject it even with one.
    // The core never attaches a paymaster, and refuses a zero fee unconditionally, so the guard holds either way.
    const maxFeePerGas = fee(price?.maxFeePerGas, "maxFeePerGas");
    const maxPriorityFeePerGas = fee(price?.maxPriorityFeePerGas, "maxPriorityFeePerGas");
    if (maxFeePerGas <= 0n) fail("ZERO_FEE", "bundler quoted maxFeePerGas " + maxFeePerGas + "; the account rejects zero-fee UserOps, nothing was signed");
    if (maxPriorityFeePerGas < 0n || maxPriorityFeePerGas > maxFeePerGas) fail("BUNDLER", "bundler gas price is inconsistent");
    const gasKind: GasKind = deploy ? "sendDeploy" : mode === "propose" ? "propose" : mode === "cancel" ? "cancel" : mode === "finalize" ? "finalize" : callKind(callData);
    const draft: UserOperationV07 = {
      sender: a.address, nonce: nonceForLeaf(epoch, st.next), callData,
      ...(deploy ? { factory: a.factory, factoryData: encodeFunctionData({ abi: FACTORY_ABI, functionName: "createAccount", args: [initial.I, initial.root, BigInt(a.dailyLimit), BigInt(a.salt)] }) } : {}),
      callGasLimit: 200_000n, verificationGasLimit: deploy ? VERIFICATION_GAS_WITH_DEPLOY : mode === "propose" ? VERIFICATION_GAS_PROPOSE : VERIFICATION_GAS_DEPLOYED, preVerificationGas: 100_000n,
      maxFeePerGas, maxPriorityFeePerGas, signature: dummySignature(st.next),
    };
    {
      // Estimate every UserOp type. A propose estimate reverts with the dummy signature (the proposal is recorded only
      // after the real signature verifies), so a failed estimate falls back to the measured default in the shared config.
      // Nothing is signed during estimation, so a bundler error is retried before the fallback.
      let est: { callGasLimit: bigint; verificationGasLimit: bigint; preVerificationGas: bigint } | null = null;
      try { est = await retryPreSignBundler(() => this.bundler.estimate(draft), true); }
      catch (e) {
        // A simulation revert (a propose with the dummy signature) falls back to the measured default.
        // A bundler that is down or refuses the estimate still fails before anything is signed.
        const msg = e instanceof Error ? e.message : String(e);
        if ((mode === "propose" || mode === "cancel") && rotationUpdateReject(msg)) updateRotationError(msg);
        if (!/0x4bd042b4|RotationNotRecorded/i.test(msg)) throw e;
        est = null;
      }
      const chosenGas = est ? marginedGas(gasKind, est) : defaultGas(gasKind);
      const fallback = rawDefaultGas(gasKind);
      // R-09: the floor a propose or cancel must not be signed under. An estimate that the ceiling would cut, or a
      // fallback the ceiling would cut, is refused before signing so the one-time leaf is not spent on an op that fails.
      const required = est ?? fallback;
      const base = est ?? { callGasLimit: chosenGas.callGasLimit, verificationGasLimit: chosenGas.verificationGasLimit, preVerificationGas: chosenGas.preVerificationGas };
      const margined = chosenGas;
      // The cap mirrors the bundler's own per-UserOp limit. If only the safety margins push the op over it while the
      // unmargined estimate fits, shrink the margins (never below the estimate) instead of refusing a valid op.
      // A-01: shrink the verificationGasLimit margin first and keep the callGasLimit and preVerificationGas margins,
      // which the bundler's estimate does not pad; only if the full margins there still do not fit are they shrunk too.
      // R4-04 / R4-05: every candidate is first fitted to the EIP-7623 floor (verificationGasLimit raised when Alto's
      // lowest bundle gas limit would not cover it), then held to the bundler's per-UserOp limit.
      const fits = (g: { callGasLimit: bigint; verificationGasLimit: bigint; preVerificationGas: bigint }) => this.bundleGas({ ...draft, ...g }) <= this.gasLimits.maxGasPerOp;
      let chosen = margined;
      if (!fits(margined)) {
        const rawGas = this.bundleGas({ ...draft, ...base });
        if (rawGas > this.gasLimits.maxGasPerOp) fail("GAS_LIMIT", "the bundler's gas estimate needs a bundle gas limit of " + rawGas + ", above the bundler's " + this.gasLimits.maxGasPerOp + " per-UserOp limit; nothing was signed");
        const search = (at: (t: bigint) => typeof margined) => {
          let lo = 0n, hi = 1000n;
          while (lo < hi) {
            const mid = (lo + hi + 1n) / 2n;
            if (fits(at(mid))) lo = mid; else hi = mid - 1n;
          }
          return at(lo);
        };
        const keepCall = { callGasLimit: margined.callGasLimit, preVerificationGas: margined.preVerificationGas };
        if (fits({ ...keepCall, verificationGasLimit: base.verificationGasLimit })) {
          chosen = search((t) => ({ ...keepCall, verificationGasLimit: base.verificationGasLimit + ((margined.verificationGasLimit - base.verificationGasLimit) * t) / 1000n }));
        } else {
          chosen = search((t) => ({
            callGasLimit: base.callGasLimit + ((margined.callGasLimit - base.callGasLimit) * t) / 1000n,
            preVerificationGas: base.preVerificationGas + ((margined.preVerificationGas - base.preVerificationGas) * t) / 1000n,
            verificationGasLimit: base.verificationGasLimit,
          }));
        }
      }
      draft.callGasLimit = chosen.callGasLimit;
      draft.preVerificationGas = chosen.preVerificationGas;
      draft.verificationGasLimit = chosen.verificationGasLimit;
      // K7-01: a successful but tiny estimate is not a safe limit. Raise each field to the measured need for this
      // operation kind. The shared minimums alone sit below those measurements.
      if (gasKind === "sendDeploy") {
        // P10M-01: the v2.4 bytecode is larger; forge measured 4,960,965 gas for a v2.4 counterfactual deploy.
        const deployFloor = accountVersionOf(a.factory) === "2.4" ? V24_VERIFICATION_GAS_WITH_DEPLOY : VERIFICATION_GAS_WITH_DEPLOY;
        // K7-03: deployment keeps the fixed 4.5M verification floor. Call and preVerification stay at least the
        // shared minimums, including after margins are shrunk toward a low estimate.
        if (draft.verificationGasLimit < deployFloor) draft.verificationGasLimit = deployFloor;
        const min = USEROP_GAS.minimums;
        if (draft.callGasLimit < BigInt(min.callGas)) draft.callGasLimit = BigInt(min.callGas);
        if (draft.preVerificationGas < BigInt(min.preVerificationGas)) draft.preVerificationGas = BigInt(min.preVerificationGas);
      } else {
        const floor = measuredFloor(gasKind);
        if (draft.verificationGasLimit < floor.verificationGasLimit) draft.verificationGasLimit = floor.verificationGasLimit;
        if (draft.callGasLimit < floor.callGasLimit) draft.callGasLimit = floor.callGasLimit;
        if (draft.preVerificationGas < floor.preVerificationGas) draft.preVerificationGas = floor.preVerificationGas;
      }
      if (mode === "propose" || mode === "cancel" || mode === "finalize") {
        const over = (name: string, got: bigint, max: bigint) => got > max ? name + " " + got + " is above the ceiling " + max : null;
        const bad = [over("verificationGasLimit", draft.verificationGasLimit, ROTATION_MAX_VERIFICATION_GAS), over("callGasLimit", draft.callGasLimit, ROTATION_MAX_CALL_GAS),
          over("preVerificationGas", draft.preVerificationGas, ROTATION_MAX_PREVERIFICATION_GAS)].filter(Boolean);
        if (bad.length) fail("GAS_LIMIT", "a " + mode + " would exceed the rotation gas ceilings (" + bad.join("; ") + "); nothing was signed, so no one-time key was used.");
      }
      if (mode === "propose" || mode === "cancel") {
        // R-09 / K7-01: compare against the measured floor, and also against a higher estimate or fallback, so a
        // ceiling cannot cut the signed gas below what this operation needs.
        const floor = measuredFloor(gasKind);
        const need = {
          verificationGasLimit: required.verificationGasLimit > floor.verificationGasLimit ? required.verificationGasLimit : floor.verificationGasLimit,
          callGasLimit: required.callGasLimit > floor.callGasLimit ? required.callGasLimit : floor.callGasLimit,
          preVerificationGas: required.preVerificationGas > floor.preVerificationGas ? required.preVerificationGas : floor.preVerificationGas,
        };
        const short = [
          below("verificationGasLimit", draft.verificationGasLimit, need.verificationGasLimit),
          below("callGasLimit", draft.callGasLimit, need.callGasLimit),
          below("preVerificationGas", draft.preVerificationGas, need.preVerificationGas),
        ].filter((s): s is string => s !== null);
        if (short.length) {
          const source = est ? "the bundler's estimate" : "the measured fallback";
          const what = mode === "propose" ? "a proposal" : "a cancel";
          fail("GAS_LIMIT", what + " would be signed below " + source + " or the measured gas it needs (" + short.join("; ") + "). Nothing was signed, so no one-time key was used.");
        }
      }
      if (mode === "finalize" && est) {
        // V2.3 per-field ceilings. Each field is at least the bundler's estimate, so a field above its ceiling is
        // refused rather than cut below what the estimate says the op needs (a finalize that fails wastes a leaf of
        // the pending key). Margins above a ceiling are clamped to it.
        const over = (name: string, est: bigint, max: bigint) => est > max ? name + " estimate " + est + " is above the V2.3 ceiling " + max : null;
        const bad = [over("verificationGasLimit", est.verificationGasLimit, ROTATION_MAX_VERIFICATION_GAS), over("callGasLimit", est.callGasLimit, ROTATION_MAX_CALL_GAS),
          over("preVerificationGas", est.preVerificationGas, ROTATION_MAX_PREVERIFICATION_GAS)].filter(Boolean);
        if (bad.length) fail("GAS_LIMIT", "a finalize would exceed the PQAccountV2.3 rotation gas ceilings (" + bad.join("; ") + "); nothing was signed, so no key slot of the pending key was used.");
        if (draft.verificationGasLimit > ROTATION_MAX_VERIFICATION_GAS) draft.verificationGasLimit = ROTATION_MAX_VERIFICATION_GAS;
        if (draft.callGasLimit > ROTATION_MAX_CALL_GAS) draft.callGasLimit = ROTATION_MAX_CALL_GAS;
        if (draft.preVerificationGas > ROTATION_MAX_PREVERIFICATION_GAS) draft.preVerificationGas = ROTATION_MAX_PREVERIFICATION_GAS;
      }
    }
    draft.verificationGasLimit = fitEip7623Floor(draft, this.gasLimits.executorGasMultiplier).verificationGasLimit;
    if (mode === "finalize" && draft.verificationGasLimit > ROTATION_MAX_VERIFICATION_GAS) {
      fail("GAS_LIMIT", "a finalize needs verificationGasLimit " + draft.verificationGasLimit + " to cover the EIP-7623 calldata floor, above the PQAccountV2.3 ceiling " + ROTATION_MAX_VERIFICATION_GAS + "; nothing was signed.");
    }
    const totalGas = draft.callGasLimit + draft.verificationGasLimit + draft.preVerificationGas;
    const g = this.bundleGas(draft);
    if (g > this.gasLimits.maxGasPerOp) fail("GAS_LIMIT", "UserOp needs a bundle gas limit of " + g + ", above the bundler's " + this.gasLimits.maxGasPerOp + " per-UserOp limit; nothing was signed");
    // Same test as PQAccountV2._checkGasCost: gasLimit <= cap / maxFeePerGas, against the lower of ours and the account's.
    // R5 gas: propose, cancel and finalize use the separate, higher rotation cap; ordinary sends keep the normal cap.
    const rotationOp = mode !== "normal";
    const deployOp = !rotationOp && deploy && accountVersionOf(a.factory) === "2.4";
    const capWei = rotationOp ? this.rotationCapWei(cs) : deployOp ? DEFAULT_MAX_DEPLOY_GAS_COST_WEI : this.normalCapWei(cs);
    if (rotationOp && totalGas > capWei / draft.maxFeePerGas) {
      const what = mode === "cancel" ? "a cancel with tight limits" : mode === "propose" ? "a proposal with fixed limits" : "a finalize";
      const v22 = cs.deployed && (cs.rotationGasCostCapWei === null || cs.rotationGasCostCapWei === undefined)
        ? " This account has no separate on-chain rotation cap (PQAccountV2.2), so its normal gas cost cap applies; only an account from the V2.3 factory lifts it." : "";
      fail(mode === "cancel" ? "CANCEL_GAS_CAPPED" : "ROTATION_GAS_CAPPED", what + " (" + totalGas + " gas at " + draft.maxFeePerGas + " wei) would cost " + totalGas * draft.maxFeePerGas + " wei, above the rotation gas cost cap of " + capWei + " wei; nothing was signed. Retry when the fee is lower." + v22);
    }
    if (totalGas > capWei / draft.maxFeePerGas) {
      if (deployOp) fail("GAS_CAP", "this v2.4 deployment (" + totalGas + " gas at " + draft.maxFeePerGas + " wei) would cost " + (totalGas * draft.maxFeePerGas) + " wei, above the deploy gas cost cap of " + capWei + " wei. Wait for a lower network fee and try again. Nothing was signed, so no one-time key was used.");
      fail("GAS_CAP", "maximum gas cost " + totalGas * draft.maxFeePerGas + " wei exceeds the per-op cap of " + capWei + " wei");
    }
    const leaf = cancelLeaf ?? proposeLeaf ?? st.next;
    draft.nonce = nonceForLeaf(epoch, leaf);
    draft.signature = dummySignature(leaf);
    return { key, cs, st, draft, deploy, epoch, limit, totalGas, leaf, cancelOnly, spend };
  }

  /** Bundle gas Alto checks for this op once its verificationGasLimit is fitted to the EIP-7623 floor (altoUpper). */
  private bundleGas(op: UserOperationV07): bigint {
    return bundleGasFigures(fitEip7623Floor(op, this.gasLimits.executorGasMultiplier), this.gasLimits.executorGasMultiplier).altoUpper;
  }

  /**
   * Prefund check: the EntryPoint takes up to totalGas x maxFeePerGas from the account's deposit first and asks the
   * account's balance only for the rest, while any value the call sends can only come from the balance (A-02). So the
   * balance must cover max(0, prefund - deposit) + value. Refuses before signing when it does not, so no leaf is spent
   * on an op the EntryPoint would reject (AA21) or whose transfer would revert. Runs for every mode, cancels included
   * (cancels skip gas estimation, so this is their only funds check). Fails closed (PREFUND_UNAVAILABLE) when the chain
   * reader cannot report funds (D-02 / A-04).
   */
  /** R4-07: the persisted pending-send ledger of an account. A record that fails authentication is refused (CORRUPTED). */
  private async readPending(account: Address): Promise<PendingCharge[]> {
    const s = this.session();
    const n = pendingLedgerName(account);
    const raw = await this.storage.get(STORAGE_KEYS.app(n));
    if (!raw) return [];
    const corrupted = (): never => fail("CORRUPTED", "the pending-send record of " + account + " failed authentication, so sends that may still land cannot be counted; nothing was signed. If none can still land, clear it with releasePendingSends");
    if (this.s !== s) fail("LOCKED", "wallet is locked");
    let text: string;
    try { text = await openAppData(s.dek, n, raw); } catch { return corrupted(); }
    return decodeLedger(text) ?? corrupted();
  }

  private async writePending(account: Address, list: PendingCharge[]): Promise<void> {
    const n = pendingLedgerName(account);
    if (!list.length) { await this.storage.remove(STORAGE_KEYS.app(n)); return; }
    await this.storage.set(STORAGE_KEYS.app(n), await sealAppData(this.session().dek, n, encodeLedger(list)));
  }

  /**
   * A-03 / R4-07 / R4-08: charges of this wallet's sends that may still land, from the persisted ledger (so they survive
   * a relaunch or an MV3 service-worker restart). An entry is dropped only when its outcome is settled on chain: its
   * receipt exists (included or reverted, so the chain funds reflect it), its leaf's nonce is used on chain (by it or by
   * another op, so it can no longer land), or the chain already trusts a newer key than the one that signed it. There
   * is no timer: Alto's mempool does not expire ops. releasePendingSends drops entries on the owner's explicit request.
   */
  private async pendingCharges(account: Address, chainEpoch?: bigint, exclude?: Hex): Promise<{ prefund: bigint; value: bigint }> {
    const { keep } = await this.settlePending(account, chainEpoch);
    let prefund = 0n, value = 0n;
    for (const p of keep) {
      if (p.hash === exclude) continue;
      prefund += p.prefund;
      value += p.value;
    }
    return { prefund, value };
  }

  /**
   * R5-3: drops every ledger entry that provably can no longer land, and only those. Proof comes from the chain, never
   * from a timer or from the bundler alone: the leaf's nonce is consumed (by this op: landed; by another op: foreign,
   * flagged like any other unexplained leaf use), or the chain trusts a newer key epoch. A bundler receipt only decides
   * the reason once the chain shows the leaf used (a receipt for a leaf the chain shows unused is not trusted).
   * Callers hold the account lock.
   */
  private async settlePending(account: Address, chainEpoch?: bigint): Promise<{ keep: PendingCharge[]; cleared: { p: PendingCharge; reason: PendingClearReason }[]; warning?: string }> {
    const list = await this.readPending(account);
    const keep: PendingCharge[] = [];
    const cleared: { p: PendingCharge; reason: PendingClearReason }[] = [];
    let logs: LandedUserOp[] | null | undefined;
    let logsError: string | undefined;
    const readLogs = async (): Promise<LandedUserOp[] | null> => {
      if (logs === undefined) {
        if (!this.chain.landedUserOps) { logs = null; logsError = "this chain reader cannot read transaction logs"; }
        else {
          try { logs = await this.chain.landedUserOps(account); } catch (e) {
            if (e instanceof CoreError && e.code === "LOCKED") throw e;
            logs = null;
            logsError = e instanceof LogScanError || e instanceof CoreError ? e.message : "log read failed";
          }
        }
      }
      return logs;
    };
    const gaps = new Set<string>();
    for (const p of list) {
      if (chainEpoch !== undefined && p.epoch < chainEpoch) { cleared.push({ p, reason: "rotated" }); continue; }
      const [used] = await this.chain.leafUsage(account, p.epoch, [p.leaf]);
      if (!used) { keep.push(p); continue; }
      // R5 integration: the leaf's nonce is consumed, so the op can never land and the charge is released either way.
      // The attribution only decides why: foreign needs complete evidence (another userOpHash landed on the leaf);
      // unreadable logs or a missing event are unverified, which never raises FOREIGN_SIGNER.
      const att = attributeLeaves({ epoch: Number(p.epoch), usedOnChain: [p.leaf], signed: { [p.leaf]: p.hash.slice(2) }, landed: await readLogs(), landedError: logsError, subset: true });
      if (att.foreign.length) cleared.push({ p, reason: "foreign" });
      else if (att.ours.length) cleared.push({ p, reason: "landed" });
      else { cleared.push({ p, reason: "unverified" }); for (const g of att.gaps) gaps.add(g); }
    }
    if (keep.length !== list.length) await this.writePending(account, keep);
    const foreign = cleared.filter((c) => c.reason === "foreign");
    for (const c of foreign) await this.flagForeign(account, Number(c.p.epoch), [], {}, [c.p.leaf]);
    const notes: string[] = [];
    if (foreign.length) notes.push(FOREIGN_WARNING(foreign.map((c) => c.p.leaf)) + " The pending send held on " + (foreign.length === 1 ? "that leaf" : "those leaves") + " can never land and was released.");
    const unk = cleared.filter((c) => c.reason === "unverified");
    for (const c of unk) await this.markUnverified(account, Number(c.p.epoch), [c.p.leaf]);
    if (unk.length) {
      notes.push("Couldn't verify who used key slot " + unk.map((c) => c.p.leaf).join(", ") + (gaps.size ? " (" + [...gaps].join("; ") + ")" : "")
        + ". The pending send held there can no longer land and was released. This is not proof of a problem, but it is not confirmed safe either, so ordinary sends pause until a later check confirms it or you acknowledge it; check the account activity or add another RPC.");
    }
    return { keep, cleared, ...(notes.length ? { warning: notes.join(" ") } : {}) };
  }

  /**
   * R5-3: checks this account's held pending-send charges against the chain (receipts, leaf nonces, key epoch) and
   * clears each one that provably can no longer land. Never clears on age alone. Manual release stays available
   * (releasePendingSends) for an owner who knows a send is gone.
   */
  async reconcilePendingSends(accountId: string): Promise<PendingReconcileReport> {
    const a = this.acct(accountId);
    return withLock("account:" + a.address, async () => {
      await this.checkChain();
      const cs = await this.chain.accountState(a.address);
      const r = await this.settlePending(a.address, cs.deployed ? cs.epoch : undefined);
      // Best effort: re-check unverified leaf uses of the key the chain trusts (skipped when it is not one we hold).
      await this.reconcile(a).then(({ key }) => this.recheckUnverified(a, key, cs.deployed)).catch((e) => { if (e instanceof CoreError && e.code === "LOCKED") throw e; });
      return {
        accountId: a.id, address: a.address, held: r.keep.length,
        cleared: r.cleared.map(({ p, reason }) => ({ userOpHash: p.hash, leaf: p.leaf, epoch: Number(p.epoch), reason })),
        ...(r.warning ? { warning: r.warning } : {}),
      };
    });
  }

  /** R5-3: reconcilePendingSends for every account (for unlock and a periodic alarm). An account that fails is skipped. */
  async reconcileAllPendingSends(): Promise<PendingReconcileReport[]> {
    const out: PendingReconcileReport[] = [];
    for (const a of [...this.session().data.accounts]) {
      try {
        if (!(await this.storage.get(STORAGE_KEYS.app(pendingLedgerName(a.address))))) continue;
        out.push(await this.reconcilePendingSends(a.id));
      } catch (e) {
        if (e instanceof CoreError && e.code === "LOCKED") throw e;
      }
    }
    return out;
  }

  /**
   * Prefund check: the EntryPoint takes up to totalGas x maxFeePerGas from the account's deposit first and asks the
   * account's balance only for the rest, while any value the call sends can only come from the balance (A-02). So the
   * balance must cover max(0, prefund - deposit) + value, plus the charges of this wallet's sends that may still land.
   * Refuses before signing when it does not. Runs for every mode, cancels included. Fails closed (PREFUND_UNAVAILABLE)
   * when the chain reader cannot report funds (D-02 / A-04).
   */
  private async checkPrefund(account: Address, totalGas: bigint, maxFeePerGas: bigint, value: bigint, chainEpoch?: bigint, exclude?: Hex) {
    const readFunds = this.chain.accountFunds?.bind(this.chain);
    if (!readFunds) fail("PREFUND_UNAVAILABLE", "the chain reader cannot report the account's balance and EntryPoint deposit, so the prefund check cannot run; nothing was signed");
    const own = totalGas * maxFeePerGas;
    const pend = await this.pendingCharges(account, chainEpoch, exclude);
    const prefund = own + pend.prefund;
    let f: { balance: bigint; deposit: bigint };
    try { f = await readFunds!(account); } catch (e) {
      if (e instanceof CoreError && (e.code === "LOCKED" || e.code === "CORRUPTED" || e.code === "PREFUND_UNAVAILABLE")) throw e;
      return fail("PREFUND_UNAVAILABLE", "balance unavailable: the account's balance and EntryPoint deposit could not be read (" + (e instanceof Error ? e.message : String(e)) + "); nothing was signed");
    }
    if (typeof f?.balance !== "bigint" || typeof f?.deposit !== "bigint" || f.balance < 0n || f.deposit < 0n) fail("PREFUND_UNAVAILABLE", "balance unavailable: the chain reader returned invalid account funds; nothing was signed");
    const allValue = value + pend.value;
    const fromBalance = prefund > f.deposit ? prefund - f.deposit : 0n;
    const needed = fromBalance + allValue;
    if (f.balance < needed) {
      fail("INSUFFICIENT_FUNDS", "insufficient funds: the account's balance is " + f.balance + " wei (EntryPoint deposit " + f.deposit + " wei), but this UserOp needs "
        + needed + " wei from the balance (" + prefund + " wei prefund for " + totalGas + " gas at " + maxFeePerGas + " wei" + (pend.prefund > 0n ? " plus pending sends" : "") + ", " + (prefund - fromBalance) + " of it from the deposit"
        + (allValue > 0n ? ", plus " + allValue + " wei value, which the deposit cannot pay" : "")
        + (pend.prefund + pend.value > 0n ? "; includes " + pend.prefund + " wei prefund and " + pend.value + " wei value of this wallet's sends that are still pending" : "") + "); nothing was signed");
    }
    return { prefund: own, value, balance: f.balance, deposit: f.deposit, neededFromBalance: needed, pendingPrefund: pend.prefund, pendingValue: pend.value };
  }

  beginSubmissionTracking(): SubmissionTracker {
    this.submissionTracker = { items: [], listeners: [] };
    return this.submissionTracker;
  }
  activityAddress(accountId: string): string | null {
    if (!this.isLocked()) {
      try {
        const address = this.getAddress(accountId).toLowerCase();
        this.activityAddresses.set(accountId, address);
        return address;
      } catch { return null; }
    }
    return this.activityAddresses.get(accountId) ?? null;
  }
  /** Receipt wait used by submitAndWait. Activity uses the same bound before a never-landed op is shown as failed. */
  get receiptWaitMs(): number { return this.receiptTimeoutMs; }

  /** Reads the saved pending ledger without waiting for the account lock or changing it. */
  async storedPendingSends(accountId: string): Promise<PendingSend[]> {
    const a = this.acct(accountId);
    return (await this.readPending(a.address)).map((p) => ({ userOpHash: p.hash, leaf: p.leaf, epoch: Number(p.epoch), prefundWei: p.prefund, valueWei: p.value, since: p.at }));
  }

  /** Sends of this account that may still land and are held against its funds. Refreshes the list against the chain first. */
  async pendingSends(accountId: string): Promise<PendingSend[]> {
    const a = this.acct(accountId);
    return withLock("account:" + a.address, async () => {
      await this.pendingCharges(a.address, (await this.chain.accountState(a.address)).epoch);
      return (await this.readPending(a.address)).map((p) => ({ userOpHash: p.hash, leaf: p.leaf, epoch: Number(p.epoch), prefundWei: p.prefund, valueWei: p.value, since: p.at }));
    });
  }

  /**
   * Stops holding the given pending sends (all of them when no hashes are given) against the account's funds, but only
   * those the chain proves can no longer land: the chain trusts a newer key epoch than the one that signed the op, or the
   * op's leaf nonce is used on chain (by this op, which then landed, or by another op). Never releases on the owner's
   * word, a timer or a bundler's word. If any targeted send could still land, nothing is released and the call fails
   * with PENDING_MAY_LAND. A record that fails authentication is kept (CORRUPTED). Never touches leaf records or stored
   * ops: the leaf stays used by this wallet. Returns how many entries were dropped.
   */
  async releasePendingSends(accountId: string, userOpHashes?: Hex[]): Promise<number> {
    const a = this.acct(accountId);
    return withLock("account:" + a.address, async () => {
      const list = await this.readPending(a.address);
      if (!list.length) return 0;
      const want = userOpHashes ? new Set(userOpHashes.map((h) => String(h).toLowerCase())) : null;
      const targets = want ? list.filter((p) => want.has(p.hash)) : list;
      if (!targets.length) return 0;
      const stillPossible = () => fail("PENDING_MAY_LAND", "This send could still go through. Wait, or resend it.");
      let chainEpoch: bigint | undefined;
      try {
        await this.checkChain();
        const cs = await this.chain.accountState(a.address);
        chainEpoch = cs.deployed ? cs.epoch : undefined;
      } catch (e) {
        if (e instanceof CoreError && e.code === "LOCKED") throw e;
        return stillPossible();
      }
      const proven = new Set<string>();
      for (const p of targets) {
        if (chainEpoch !== undefined && p.epoch < chainEpoch) { proven.add(p.hash); continue; }
        let used: boolean | undefined;
        try { [used] = await this.chain.leafUsage(a.address, p.epoch, [p.leaf]); } catch (e) {
          if (e instanceof CoreError && e.code === "LOCKED") throw e;
        }
        if (used === true) proven.add(p.hash);
      }
      if (proven.size !== targets.length) return stillPossible();
      await this.writePending(a.address, list.filter((p) => !proven.has(p.hash)));
      return proven.size;
    });
  }

  /**
   * Rebuilds a pending-send record that fails authentication (CORRUPTED), from this wallet's stored signed ops and the
   * chain, with the same rule as releasePendingSends: a hold is dropped only when the chain proves the op can no longer
   * land (the chain trusts a newer key epoch, or the op's leaf nonce is used on chain). Otherwise the hold is rebuilt
   * from the stored op (its maximum prefund and value), so the funds stay counted. A bound leaf whose stored op is gone
   * and that the chain does not prove settled cannot be priced, so nothing is changed and the record stays CORRUPTED.
   * Never touches leaf records or stored ops: every leaf stays as it was. Signs nothing. A healthy record is left alone
   * (returns rebuilt: false).
   */
  async recoverPendingLedger(accountId: string): Promise<{ accountId: string; rebuilt: boolean; held: number; cleared: number }> {
    const a = this.acct(accountId);
    return withLock("account:" + a.address, async () => {
      const n = pendingLedgerName(a.address);
      const raw = await this.storage.get(STORAGE_KEYS.app(n));
      if (!raw) return { accountId: a.id, rebuilt: false, held: 0, cleared: 0 };
      try { const l = await this.readPending(a.address); return { accountId: a.id, rebuilt: false, held: l.length, cleared: 0 }; }
      catch (e) { if (!(e instanceof CoreError && e.code === "CORRUPTED")) throw e; }
      await this.checkChain();
      const cs = await this.chain.accountState(a.address);
      const chainEpoch = cs.deployed ? cs.epoch : undefined;
      const held: PendingCharge[] = [];
      let cleared = 0;
      const stuck = (why: string): never => fail("CORRUPTED", "the pending-send record of " + a.address + " could not be rebuilt: " + why + "; it stays blocked and nothing was changed");
      for (const k of a.keys) {
        const root = rootKey(k);
        const l = await this.session().leaves.load(root);
        const pops = (await loadPendingOps(this.storage, root)).filter((o) => o.epoch === k.epoch && eqHex(o.op.sender, a.address));
        const rops = (await loadRotationOps(this.storage, root)).filter((o) => o.epoch === k.epoch && eqHex(o.op.sender, a.address) && !isUnsigned(o));
        const stored = new Map<number, StoredPendingOp>();
        for (const o of [...pops, ...rops]) if (!stored.has(o.leaf)) stored.set(o.leaf, o);
        const leaves = new Set<number>(stored.keys());
        if (l.status === "ok") for (const q of Object.keys(l.state!.signed)) leaves.add(Number(q));
        else stuck("the key records of epoch " + k.epoch + " are " + l.status + ", so its signed key slots can't be listed; recover the key records first");
        for (const q of [...leaves].sort((x, y) => x - y)) {
          if (chainEpoch !== undefined && BigInt(k.epoch) < chainEpoch) { cleared++; continue; }
          const [used] = await this.chain.leafUsage(a.address, BigInt(k.epoch), [q]);
          if (used) { cleared++; continue; }
          const o = stored.get(q);
          if (!o) stuck("key slot " + q + " of epoch " + k.epoch + " was signed here, its stored transaction is gone, and the chain does not show it settled");
          if (l.status === "ok" && !this.storedOpValid(k, l.state!.signed, a.address, o!)) stuck("the stored transaction for key slot " + q + " of epoch " + k.epoch + " does not match this wallet's key records");
          let value = 0n;
          try {
            const d = decodeFunctionData({ abi: ACCOUNT_ABI, data: o!.op.callData });
            if (d.functionName === "execute") value = (d.args as readonly unknown[])[1] as bigint;
          } catch { /* rotation ops move no value */ }
          const prefund = (o!.op.callGasLimit + o!.op.verificationGasLimit + o!.op.preVerificationGas) * o!.op.maxFeePerGas;
          if (!held.some((p) => p.hash === o!.hash)) held.push({ hash: o!.hash, epoch: BigInt(k.epoch), leaf: q, prefund, value, at: o!.at });
        }
      }
      await this.writePending(a.address, held);
      return { accountId: a.id, rebuilt: true, held: held.length, cleared };
    });
  }

  private validateCall(req: SendRequest): { a: AccountRecord; callData: Hex; to: Address; value: bigint } {
    this.session();
    if (!req || typeof req !== "object") fail("INVALID_INPUT", "missing request");
    if (typeof req.to !== "string" || !isAddress(req.to, { strict: false })) fail("INVALID_INPUT", "invalid recipient address");
    let value: bigint;
    try { value = BigInt(req.valueWei); } catch { return fail("INVALID_INPUT", "valueWei must be an integer"); }
    if (value < 0n || value >= 1n << 256n) fail("INVALID_INPUT", "valueWei out of range");
    const data = req.data ?? "0x";
    if (!isHex(data, { strict: true }) || data.length % 2 !== 0) fail("INVALID_INPUT", "data must be 0x-prefixed hex bytes");
    const a = this.acct(req.accountId);
    const to = getAddress(req.to);
    if (to === a.address && data !== "0x") fail("INVALID_INPUT", "calls into the account itself are not allowed here; key rotation goes through planRotation/executeRotation");
    if (to === getAddress(ENTRYPOINT_V07)) fail("INVALID_INPUT", "the EntryPoint is not a call target (PQAccountV2 forbids it)");
    return { a, to, value, callData: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: [to, value, data] }) };
  }

  /**
   * Exactly the gas limits and fees buildAndSend would use if called now (same estimate, same margins and caps).
   * Signs nothing and consumes no leaf. maxCostWei is the most the UserOp can be charged; actual cost is usually lower.
   */
  async estimate(req: SendRequest): Promise<GasQuote> {
    const { a, callData, to, value } = this.validateCall(req);
    return withLock("account:" + a.address, async () => {
      const p = await this.prepare(a, callData, "normal", { to, value });
      // Info (RECHECK4 A I-1): the same prefund check send runs, reported instead of thrown so the review can show it.
      let prefund: PrefundStatus;
      try {
        const c = await this.checkPrefund(a.address, p.totalGas, p.draft.maxFeePerGas, value, p.cs.epoch);
        prefund = { ok: true, balanceWei: c.balance, depositWei: c.deposit, neededFromBalanceWei: c.neededFromBalance, pendingPrefundWei: c.pendingPrefund, pendingValueWei: c.pendingValue };
      } catch (e) {
        if (!(e instanceof CoreError) || !(e.code === "CHAIN" || e.code === "PREFUND_UNAVAILABLE" || e.code === "INSUFFICIENT_FUNDS")) throw e;
        prefund = { ok: false, code: e.code, message: e.message };
      }
      return {
        prefund,
        callGasLimit: p.draft.callGasLimit, verificationGasLimit: p.draft.verificationGasLimit, preVerificationGas: p.draft.preVerificationGas,
        totalGas: p.totalGas, maxFeePerGas: p.draft.maxFeePerGas, maxPriorityFeePerGas: p.draft.maxPriorityFeePerGas,
        maxCostWei: p.totalGas * p.draft.maxFeePerGas, deploysAccount: p.deploy, leaf: p.st.next,
      };
    });
  }

  private async sendCall(a: AccountRecord, callData: Hex, mode: SendMode, spend?: { to: Address; value: bigint }, allowNewLeaf = false, feeCap?: FeeCap): Promise<SendResult> {
    // Ordinary sends only: rotation modes may resend an op signed by an earlier call, so their errors are never marked.
    const progress = { signed: mode !== "normal" };
    try { return await this.sendCallInner(a, callData, mode, progress, spend, allowNewLeaf, feeCap); }
    catch (e) { throw progress.signed ? e : markNothingSigned(e); }
  }

  private async sendCallInner(a: AccountRecord, callData: Hex, mode: SendMode, progress: { signed: boolean }, spend?: { to: Address; value: bigint }, allowNewLeaf = false, feeCap?: FeeCap): Promise<SendResult> {
    return withLock("account:" + a.address, async () => {
      const s = this.session();
      let note: string | undefined;
      if (mode !== "normal") {
        const re = await this.rebroadcastStored(a, mode, callData, allowNewLeaf);
        if (re.result) return re.result;
        note = re.note;
        if (note && mode === "cancel" && !(await this.reconcile(a)).cs.pending) {
          // The resend was refused because nothing is pending any more (for example a thief cancelled its own
          // proposal first): a new cancel would only fail too, so sign nothing.
          fail("INVALID_INPUT", "no rotation is pending on chain any more; nothing was signed (" + note + ")");
        }
      }
      const { key, cs, st, draft, deploy, epoch, limit, leaf: p0Leaf, cancelOnly, totalGas } = await this.prepare(a, callData, mode, spend);
      // E-05: the fee that will be signed must not exceed the fee the user reviewed. Checked before any leaf is reserved.
      if (feeCap && (draft.maxFeePerGas > feeCap.maxFeePerGas || draft.maxPriorityFeePerGas > feeCap.maxPriorityFeePerGas)) {
        fail("FEE_CHANGED", "the network fee rose above the reviewed maximum (" + feeCap.maxFeePerGas + " to " + draft.maxFeePerGas + " wei maxFeePerGas); nothing was signed. Review the transaction again.");
      }
      if (mode === "normal") await this.assertUsageProven(a, key, st.next);
      if (mode === "normal") await this.assertNoForeign(a, key.epoch);
      const funds = await this.checkPrefund(a.address, totalGas, draft.maxFeePerGas, mode === "normal" && spend ? spend.value : 0n, cs.epoch);
      const charge = { prefund: funds.prefund, value: funds.value };
      const root = rootKey(key);
      let warning: string | undefined = note;
      if (mode === "normal" && st.next + 1 >= WARN_AT) {
        await this.ensurePendingKey(a);
        const left = Math.max(0, NORMAL_LEAVES - st.next - 1);
        warning = (st.next + 1 >= ROTATE_URGENT_AT ? "ROTATE NOW: only " + left + " ordinary sends left on this key. " : "Rotate soon: " + left + " ordinary sends left on this key. ")
          + "Ordinary sends stop at leaf " + NORMAL_LEAVES + ". Export a backup and run executeRotation now (the rotation has a 48 h security delay)";
      }
      // A-06: the bundler rejects an op whose fees are below its current floor, after the leaf is signed. Re-read the
      // quote right before reserving the leaf and refuse (FEE_CHANGED) if it rose above what this op pays.
      const again = await this.bundler.gasPrice();
      const nowFee = fee(again?.maxFeePerGas, "maxFeePerGas"), nowTip = fee(again?.maxPriorityFeePerGas, "maxPriorityFeePerGas");
      if (nowFee > draft.maxFeePerGas || nowTip > draft.maxPriorityFeePerGas) {
        fail("FEE_CHANGED", "the bundler's gas price rose from " + draft.maxFeePerGas + " to " + nowFee + " wei maxFeePerGas (priority " + draft.maxPriorityFeePerGas + " to " + nowTip + "); nothing was signed. Retry to use the new price.");
      }
      const signed = await withLock("leaf:" + root, async () => {
        const single = cancelOnly || mode === "propose";
        const q = cancelOnly ? await s.leaves.claimCancelLeaf(root, p0Leaf)
          : mode === "propose" ? await s.leaves.claimProposeLeaf(root, p0Leaf, true) : await s.leaves.reserve(root, limit);
        // A cancel-only or propose leaf was picked from a fresh scan of its class, possibly below the counter: re-check
        // just it. B-08: an ordinary-leaf window stops at 1008, so used propose or cancel leaves never read as a rollback.
        const window = single ? [q] : Array.from({ length: Math.max(1, Math.min(GUARD_WINDOW, NORMAL_LEAVES - q)) }, (_, i) => q + i);
        const used = await this.chain.leafUsage(a.address, epoch, window);
        if (used.length !== window.length) fail("CHAIN", "incomplete leaf usage reply");
        if (single && used[0]) fail("ROLLBACK_DETECTED", (cancelOnly ? "cancel-only" : "propose") + " leaf " + q + " was used on chain meanwhile; nothing was signed. Retry.");
        if (used.some(Boolean)) {
          const usage = await this.scanUsage(a.address, key.epoch);
          const maxUsed = normalMaxUsed(usage);
          const seen = this.highestOrdinarySeen(usage, st.next, await this.storedBindings(root, key.epoch, a.address));
          const target = Math.max(maxUsed + 1 + this.margin, seen + 1 + RECOVERY_LEAF_GAP);
          // E-03: never skip a large part of the key on a usage report that no transaction on chain backs up.
          const claimed = usage.flatMap((u, i) => (u && i >= q && i < NORMAL_LEAVES ? [i] : []));
          if (maxUsed - q + 1 > UNPROVEN_JUMP_LIMIT && !(await this.usageProven(a.address, key.epoch, claimed))) {
            fail("CHAIN_UNCONFIRMED", "the network reports key slots of this key as used, but no transaction on chain shows it, so nothing was signed and no key slot was skipped. Try again later, or add a backup RPC in Settings.");
          }
          const ff = await s.leaves.fastForward(root, key.epoch, this.keepCancelLeaves(target + randomSkip(this.resyncJitterSpan, target), usage));
          // R5-1: a used leaf at or above our own counter was not signed here: another signer is active right now.
          const flagged = await this.flagForeign(a.address, key.epoch, usage, ff.signed);
          fail("ROLLBACK_DETECTED", "local leaf state was behind the chain (restored or rolled back); skipped past used leaves, nothing was signed." +
            (flagged.length && mode === "normal" ? " " + FOREIGN_WARNING(flagged) + " Ordinary sends are paused until you acknowledge it (acknowledgeForeignLeaves) or rotate the key." : " Retry."));
        }
        const op: UserOperationV07 = { ...draft, nonce: nonceForLeaf(epoch, q), signature: "0x" };
        if (op.maxFeePerGas <= 0n) fail("ZERO_FEE", "refusing to sign a UserOp with maxFeePerGas 0");
        const hash = userOpHash(op, this.chainId, ENTRYPOINT_V07).toLowerCase() as Hex;
        const remote = await this.chain.entryPointUserOpHash(packUserOp(op));
        if (remote.toLowerCase() !== hash) fail("CHAIN", "EntryPoint hash disagrees with the locally computed UserOp hash; nothing was signed");
        await s.leaves.bind(root, q, hash.slice(2), { reclaimConflict: mode === "propose" });
        // R5-1: write-ahead record of the exact unsigned rotation op, so a crash after signing can rebuild the identical
        // signature (LMS signing here is deterministic in seed, leaf and message) instead of losing the op.
        if (mode !== "normal") await putRotationOp(this.storage, root, { mode, leaf: q, epoch: key.epoch, hash, op: { ...op, signature: "0x" }, at: Date.now() });
        const sig = await this.signBound(key, q, hexToBytes(hash.slice(2)));
        progress.signed = true;
        op.signature = toHex(sig);
        return { op, q, hash };
      });

      // R4-01 / C7: keep every signed rotation op so a later call resends it instead of signing on another leaf.
      if (mode !== "normal") await putRotationOp(this.storage, root, { mode, leaf: signed.q, epoch: key.epoch, hash: signed.hash, op: signed.op, at: Date.now() });
      // R5: keep the signed ordinary op until it settles, so resendPending can hand it on unchanged (no new leaf).
      else await putPendingOp(this.storage, root, { leaf: signed.q, epoch: key.epoch, hash: signed.hash, op: signed.op, at: Date.now() });
      return this.submitAndWait(a, key, signed, deploy, warning, charge);
    });
  }

  /**
   * Sends a signed op (new or resent) and waits for its receipt; "pending" (leaf kept used, charge counted) if none
   * arrives in time. R4-07: the charge is written to the persisted ledger before the op leaves this process, so a crash,
   * relaunch or MV3 worker restart while it is in flight still counts it. A resend of a stored op reuses the ledger
   * entry already held under its userOpHash, so a charge is never counted twice.
   */
  private async submitAndWait(a: AccountRecord, key: KeyRecord, signed: { op: UserOperationV07; q: number; hash: Hex }, deploy: boolean,
    warning: string | undefined, charge: { prefund: bigint; value: bigint }, rebroadcast = false): Promise<SendResult> {
    if (signed.op.maxFeePerGas <= 0n) fail("ZERO_FEE", "refusing to send a UserOp with maxFeePerGas 0");
    const epoch = BigInt(key.epoch);
    const held = await this.readPending(a.address);
    const added = !held.some((p) => p.hash === signed.hash);
    if (added) await this.writePending(a.address, [...held, { hash: signed.hash, epoch, leaf: signed.q, ...charge, at: Date.now() }]);
    if (!this.isLocked()) {
      for (const account of this.listAccounts()) this.activityAddress(account.id);
    }
    const tracker = this.submissionTracker;
    const submission: SubmissionRecord = { address: a.address.toLowerCase(), userOpHash: signed.hash, leaf: signed.q };
    tracker.items.push(submission);
    for (const listener of tracker.listeners) await listener(submission).catch(() => undefined);
    const settled = async () => { if (this.isLocked()) return; const l = await this.readPending(a.address); if (this.isLocked()) return; await this.writePending(a.address, l.filter((p) => p.hash !== signed.hash)); };
    let submitError: unknown;
    let unprovenReject = false;
    let receiptNote: string | undefined;
    const cens: CensorState = { since: null, polls: 0, sincePoll: 0, tried: new Set<number>(), selfTried: false, done: false, notes: [] };
    const fb = this.bundler instanceof FailoverBundler ? this.bundler : null;
    try {
      const sent = fb ? await fb.sendFrom(0, signed.op).then((x) => { cens.tried.add(x.index); return x.hash; }) : await this.bundler.send(signed.op);
      // C3: a mismatching hash in the reply proves nothing about our op; poll for our own hash's receipt instead.
      if (typeof sent !== "string" || sent.toLowerCase() !== signed.hash) submitError = new CoreError("BUNDLER", "bundler returned a different userOpHash (" + String(sent) + ")");
    } catch (e) {
      // D-05 / R4-06: unless the bundler definitely refused it, the signed op may have reached the bundler. Look for its
      // receipt; if there is none, report it as pending (leaf kept used) instead of an error that invites a retry that
      // could pay twice. A definite rejection is rethrown. A resent op the bundler already holds is fine. A rejected
      // resend keeps a ledger entry it did not create: an earlier submission of the same op may still be held.
      if (!(rebroadcast && alreadyKnown(e))) {
        // An update or underpriced preVerificationGas refusal will not land through this bundler. Stop here so a
        // later retry cannot sign the rotation again on a fresh leaf.
        if (isRotationCall(signed.op.callData) && e instanceof Error && rotationUpdateReject(e.message)) {
          if (added) await settled();
          updateRotationError(e.message);
        }
        // R5 review (HIGH-2): a bundler's word that it refused the op is not proof it can never land (it may still hold
        // and include it). The charge and stored op are dropped only when the chain refuses the op too.
        if (submitRejected(e) && (rebroadcast || await this.chainRefuses(a, key, signed))) {
          if (added) await settled();
          if (!rebroadcast) await deletePendingOp(this.storage, rootKey(key), [signed.hash]);
          throw e;
        }
        if (submitRejected(e)) unprovenReject = true;
        submitError = e;
      }
    }
    const base = { userOpHash: signed.hash, leaf: signed.q, epoch: key.epoch, deployedAccount: deploy, warning, ...(rebroadcast ? { rebroadcast: true } : {}) };
    const deadline = Date.now() + this.receiptTimeoutMs;
    const noted = () => [warning, ...cens.notes].filter(Boolean).join(" ") || undefined;
    while (Date.now() < deadline) {
      const r = await this.bundler.receipt(signed.hash).catch(() => null);
      if (r) {
        // R5 review (MED-1): a receipt is a bundler's claim. Only the chain settles the op: its leaf must be used and a
        // UserOperationEvent with this userOpHash must be in the logs.
        const c = await this.confirmOnChain(a, key, signed).catch(() => ({ owner: "unread" as const }));
        if (c.owner === "ours") {
          await settled();
          await deletePendingOp(this.storage, rootKey(key), [signed.hash]);
          const w = noted();
          return { ...base, ...(w !== undefined ? { warning: w } : {}), status: c.success ? "included" : "reverted", txHash: r.txHash, blockNumber: c.blockNumber, actualGasUsed: r.actualGasUsed, actualGasCost: r.actualGasCost, reason: r.reason } satisfies SendResult;
        }
        if (c.owner === "foreign") {
          await settled();
          await deletePendingOp(this.storage, rootKey(key), [signed.hash]);
          await this.flagForeign(a.address, key.epoch, [], {}, [signed.q]);
          fail("FOREIGN_SIGNER", FOREIGN_WARNING([signed.q]) + " This UserOp can never land; its held funds were released. Ordinary sends are paused until you acknowledge it (acknowledgeForeignLeaves) or rotate the key.");
        }
        if (c.owner === "unverified") {
          await this.markUnverified(a.address, key.epoch, [signed.q]);
          const w = [noted(), "A bundler reported this UserOp included and its key slot is used on chain, but the chain logs could not confirm it was this UserOp (" + c.why + "). Its funds stay held until a later check (reconcilePendingSends) confirms it; ordinary sends pause until then."].filter(Boolean).join(" ");
          return { ...base, status: "pending", warning: w } satisfies SendResult;
        }
        receiptNote ??= "A bundler reported a receipt for this UserOp that the chain does not confirm (its key slot is still unused); it was ignored.";
      }
      // R5: censorship / stuck-op escalation, always with this same signed op (never a new leaf).
      const esc = await this.censorshipStep(a, key, signed, cens).catch((e) => { cens.notes.push("censorship check failed (" + (e instanceof Error ? e.message : String(e)) + ")"); return null; });
      if (esc) {
        await settled();
        await deletePendingOp(this.storage, rootKey(key), [signed.hash]);
        const w = noted();
        return { ...base, ...esc, ...(w !== undefined ? { warning: w } : {}) } satisfies SendResult;
      }
      await sleep(this.receiptPollMs);
    }
    warning = [noted(), receiptNote].filter(Boolean).join(" ") || undefined;
    if (unprovenReject) {
      const why = submitError instanceof Error ? submitError.message : String(submitError);
      warning = [warning, "The bundler said it refused this UserOp (" + why + "), but the chain could not confirm it can never land, so it is kept as pending and its funds stay held. Do not send it again: retry it unchanged with resendPending, or release it with releasePendingSends only once you are sure it is gone."].filter(Boolean).join(" ");
    } else if (submitError !== undefined) {
      const why = submitError instanceof Error ? submitError.message : String(submitError);
      warning = [warning, "the bundler did not confirm receiving this UserOp (" + why + "); it was signed and may still land. Check its status (userOpHash " + signed.hash + ") before sending again."].filter(Boolean).join(" ");
    }
    return { ...base, status: "pending", ...(warning !== undefined ? { warning } : {}) } satisfies SendResult;
  }


  /**
   * R5 review (HIGH-2): true only when the chain proves the op can never land: its leaf is still unused and
   * simulateHandleOps refuses it for a reason that is not about fees. Anything else (no simulator, a fee or gas-price
   * reason, a read error, a used leaf) is not proof, and the op stays pending.
   */
  private async chainRefuses(a: AccountRecord, key: KeyRecord, signed: { op: UserOperationV07; q: number; hash: Hex }): Promise<boolean> {
    if (!this.chain.simulateHandleOps) return false;
    try {
      const [used] = await this.chain.leafUsage(a.address, BigInt(key.epoch), [signed.q]);
      if (used) return false;
      const sim = await this.chain.simulateHandleOps(signed.op);
      return !sim.ok && !/fee|gas ?price|underpriced|base ?fee/i.test(sim.reason);
    } catch (e) {
      if (e instanceof CoreError && e.code === "LOCKED") throw e;
      return false;
    }
  }

  /** R5 review (MED-1 / MED-6): who used this op's leaf, by the chain alone (leaf nonce plus UserOperationEvent logs). */
  private async confirmOnChain(a: AccountRecord, key: KeyRecord, signed: { q: number; hash: Hex }): Promise<
    { owner: "unused" } | { owner: "ours"; success: boolean; blockNumber: bigint } | { owner: "foreign" } | { owner: "unverified"; why: string }> {
    const [used] = await this.chain.leafUsage(a.address, BigInt(key.epoch), [signed.q]);
    if (!used) return { owner: "unused" };
    let landed: LandedUserOp[] | null = null, err: string | undefined;
    if (!this.chain.landedUserOps) err = "this chain reader cannot read transaction logs";
    else {
      try { landed = await this.chain.landedUserOps(a.address); } catch (e) {
        if (e instanceof CoreError && e.code === "LOCKED") throw e;
        err = e instanceof LogScanError || e instanceof CoreError ? e.message : "log read failed";
      }
    }
    const att = attributeLeaves({ epoch: key.epoch, usedOnChain: [signed.q], signed: { [signed.q]: signed.hash.slice(2) }, landed, landedError: err, subset: true });
    if (att.foreign.length) return { owner: "foreign" };
    if (att.ours.length) {
      const ev = landed!.find((l) => l.userOpHash.toLowerCase() === signed.hash);
      return { owner: "ours", success: !!ev?.success, blockNumber: ev?.blockNumber ?? 0n };
    }
    return { owner: "unverified", why: att.gaps.join("; ") || "no matching event" };
  }

  /**
   * R4-01 / C7: before a new rotation op is signed, resend this wallet's stored op of the same kind and call data,
   * byte for byte (no new signature), while its leaf is still unused on chain. A cancel that lost a race to a thief's
   * cancel becomes valid again once the thief re-proposes, so it costs the owner no further leaf. Stored ops whose leaf
   * is used on chain are dropped. Returns result null when nothing was resent; note says why a new op is needed.
   */
  private async rebroadcastStored(a: AccountRecord, mode: Exclude<SendMode, "normal">, callData: Hex, allowNewLeaf = false): Promise<{ result: SendResult | null; note?: string }> {
    const { key: active, cs } = await this.reconcile(a);
    let key = active;
    if (mode === "finalize") {
      const p = a.keys.find((k) => k.status === "pending");
      if (!p || !cs.deployed || !cs.pending || !eqHex(cs.pending.root, p.root)) return { result: null };
      key = p;
    }
    const root = rootKey(key);
    const all = await loadRotationOps(this.storage, root);
    if (!all.length) return { result: null };
    const used = await this.chain.leafUsage(a.address, BigInt(key.epoch), all.map((o) => o.leaf));
    if (used.length !== all.length) fail("CHAIN", "incomplete leaf usage reply");
    const live = all.filter((_, i) => !used[i]);
    if (live.length !== all.length) {
      const gone = new Set(all.filter((_, i) => used[i]).map((o) => o.leaf));
      await updateRotationOps(this.storage, root, (ops) => ops.filter((o) => !gone.has(o.leaf)));
    }
    // R4-03: a stored op whose leaf is used on chain by a different userOpHash means someone else signed with this key.
    let foreignNote: string | undefined;
    const gone = all.filter((_, i) => used[i]);
    if (gone.length) {
      // R5: unreadable or incomplete logs no longer pass silently: those leaves are reported unverified.
      const att = await this.attribute(a.address, key.epoch, gone.map((o) => o.leaf), Object.fromEntries(gone.map((o) => [o.leaf, o.hash.slice(2)])), cs.deployed, undefined, true);
      const notes: string[] = [];
      if (att.foreign.length) notes.push("WARNING: leaf " + att.foreign.join(", ") + " of an earlier signed " + mode + " was used on chain by a UserOp this wallet did not sign; someone else may hold this key.");
      if (att.unverified.length) notes.push("Couldn't verify who used key slot " + att.unverified.join(", ") + " of an earlier signed " + mode + " (" + att.gaps.join("; ") + "); it is not confirmed safe.");
      if (notes.length) foreignNote = notes.join(" ");
    }
    const withNote = (r: { result: SendResult | null; note?: string }): { result: SendResult | null; note?: string } => {
      if (!foreignNote) return r;
      if (r.result) return { result: { ...r.result, warning: [foreignNote, r.result.warning].filter(Boolean).join(" ") } };
      return { result: null, note: [foreignNote, r.note].filter(Boolean).join(" ") };
    };
    // R5 review: sync first, so a stored op whose binding the journal lost is re-bound before it is matched.
    const l = { state: await this.ensureLeafState(a, key, cs) };
    const pk = { lmsType: WALLET_LMS.type, lmotsType: WALLET_LMOTS.type, I: hexToBytes(key.I.slice(2)), root: hexToBytes(key.root.slice(2)) };
    const matches = (o: (typeof live)[number]) => {
      if (o.mode !== mode || o.epoch !== key.epoch || o.op.callData.toLowerCase() !== callData.toLowerCase()) return false;
      if (!eqHex(o.op.sender, a.address) || o.op.nonce !== nonceForLeaf(BigInt(key.epoch), o.leaf) || o.op.maxFeePerGas <= 0n) return false;
      if (l.state.signed[o.leaf] !== o.hash.slice(2)) return false;
      return (userOpHash({ ...o.op, signature: "0x" }, this.chainId, ENTRYPOINT_V07).toLowerCase() as Hex) === o.hash;
    };
    // R5-1: a write-ahead record (crash after binding, before the signed op was stored) is completed by re-signing the
    // same leaf over the same, durably bound message. Deterministic LMS signing yields the identical signature, so no
    // second one-time signature ever exists; signBound re-checks the binding first.
    for (const o of live) {
      if (!isUnsigned(o) || !matches(o)) continue;
      const sig = await withLock("leaf:" + root, () => this.signBound(key, o.leaf, hexToBytes(o.hash.slice(2))));
      o.op = { ...o.op, signature: toHex(sig) };
      await putRotationOp(this.storage, root, o);
    }
    const usable = live.filter((o) => {
      if (isUnsigned(o) || !matches(o)) return false;
      try { return lmsVerify(pk, hexToBytes(o.hash.slice(2)), hexToBytes(o.op.signature.slice(2))); } catch { return false; }
    });
    if (!usable.length) return withNote({ result: null });
    usable.sort((x, y) => {
      if (mode === "propose" || mode === "cancel") {
        const min = BigInt(USEROP_GAS.minimums.preVerificationGas);
        const xLow = x.op.preVerificationGas < min, yLow = y.op.preVerificationGas < min;
        if (xLow !== yLow) return xLow ? 1 : -1;
      }
      return x.op.maxFeePerGas === y.op.maxFeePerGas ? x.leaf - y.leaf : x.op.maxFeePerGas > y.op.maxFeePerGas ? -1 : 1;
    });
    const o = usable[0];
    // R5: with several bundlers the lowest quote counts, so one bundler quoting high cannot force a new signature.
    const price = this.bundler.lowestGasPrice ? await this.bundler.lowestGasPrice() : await this.bundler.gasPrice();
    const nowFee = fee(price?.maxFeePerGas, "maxFeePerGas"), nowTip = fee(price?.maxPriorityFeePerGas, "maxPriorityFeePerGas");
    const underpriced = nowFee > o.op.maxFeePerGas || nowTip > o.op.maxPriorityFeePerGas;
    if (underpriced && allowNewLeaf) {
      return withNote({ result: null, note: "an earlier signed " + mode + " on leaf " + o.leaf + " pays less than the bundler's current price, so a new one was signed as you allowed; the earlier one may still land." });
    }
    // R5 review (LOW-9): a higher quote alone never costs a new rotation leaf; the stored op is resent unchanged first.
    // The resent op's own ledger entry (if any) is left in place and excluded here, so its charge is counted once.
    const funds = await this.checkPrefund(a.address, o.op.callGasLimit + o.op.verificationGasLimit + o.op.preVerificationGas, o.op.maxFeePerGas, 0n, cs.epoch, o.hash);
    const charge = { prefund: funds.prefund, value: funds.value };
    // A cancel refused while a rotation is pending again (a thief cancelled and re-proposed between our reads and the
    // bundler's check) is resent a few times: each such round costs the thief a proposal leaf and the owner nothing.
    for (let attempt = 0; ; attempt++) {
      try {
        return withNote({ result: await this.submitAndWait(a, key, { op: o.op, q: o.leaf, hash: o.hash }, false, undefined, charge, true) });
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        // A stored op from an older wallet is resent unchanged and can be rejected. Do not retry it into a new leaf.
        if (rotationUpdateReject(why) || why.includes(UPDATE_WALLET)) {
          // Explicit confirmation signs one replacement. The earlier signed operation remains stored and bound.
          if (allowNewLeaf && (mode === "propose" || mode === "cancel")) {
            return withNote({ result: null, note: "the earlier signed " + mode + " on leaf " + o.leaf + " was rejected; a replacement was signed as you allowed." });
          }
          updateRotationError(why);
        }
        const retry = mode === "cancel" && attempt < 3 && !!(await this.chain.accountState(a.address)).pending
          && !(await this.chain.leafUsage(a.address, BigInt(key.epoch), [o.leaf]))[0];
        if (!retry) {
          if (underpriced) {
            fail("FEE_CHANGED", "the earlier signed " + mode + " on leaf " + o.leaf + " pays " + o.op.maxFeePerGas + " wei maxFeePerGas, below the bundler's current " + nowFee + ", and the bundler did not take it (" + why + "). Nothing new was signed. Retry later, or confirm signing a new one on another one-time key slot (allowNewLeaf); the earlier one may still land.");
          }
          // R5: a refusal is accepted as genuine only if the chain refuses the op too; otherwise no new leaf is signed.
          const c = await this.censorCheck(a, key, { op: o.op, q: o.leaf, hash: o.hash }, e, mode);
          if (c.result) return withNote({ result: c.result });
          if (c.refuse) fail("BUNDLER", [foreignNote, c.refuse].filter(Boolean).join(" "));
          return withNote({ result: null, note: "the bundler refused to resend the earlier signed " + mode + " on leaf " + o.leaf + " (" + why + ")" + (c.note ? "; " + c.note : "") + ", so a new one was signed." });
        }
      }
    }
  }


  /**
   * R5: one escalation step for a signed op that has not landed. After censorshipBlocks blocks (or polls, when the
   * reader has no blockNumber) with the op's leaf still unused, the SAME signed op goes to the next untried bundler; when
   * every bundler has had it, it is self-bundled once (if configured). Returns the final outcome only when self-bundling
   * settled it. Never signs.
   */
  private async censorshipStep(a: AccountRecord, key: KeyRecord, signed: { op: UserOperationV07; q: number; hash: Hex }, c: CensorState): Promise<Pick<SendResult, "status" | "txHash" | "blockNumber"> | null> {
    if (c.done) return null;
    const fb = this.bundler instanceof FailoverBundler && this.bundler.size > 1 ? this.bundler : null;
    if (!fb && !this.selfBundler) { c.done = true; return null; }
    c.polls += 1;
    const block = this.chain.blockNumber ? await this.chain.blockNumber() : null;
    if (c.since === null) { c.since = block ?? 0n; c.sincePoll = c.polls; return null; }
    const waited = block !== null ? block - c.since : BigInt(c.polls - c.sincePoll);
    if (waited < BigInt(this.censorshipBlocks)) return null;
    if ((await this.chain.leafUsage(a.address, BigInt(key.epoch), [signed.q]))[0]) { c.done = true; return null; }
    const others = block !== null && this.chain.userOpsLandedSince ? await this.chain.userOpsLandedSince(c.since).catch(() => undefined) : undefined;
    const why = "not included after " + waited + (block !== null ? " blocks" : " checks") + (others ? " while " + others + " other UserOp(s) landed (likely censorship)" : "");
    c.since = block ?? 0n;
    c.sincePoll = c.polls;
    const next = fb ? [...Array(fb.size).keys()].find((i) => !c.tried.has(i)) : undefined;
    if (fb && next !== undefined) {
      c.tried.add(next);
      let took = true;
      await fb.sendTo(next, signed.op).catch((e) => { if (!alreadyKnown(e)) { took = false; c.notes.push("bundler " + (next + 1) + " did not take it either (" + (e instanceof Error ? e.message : String(e)) + ")."); } });
      if (took) c.notes.push("This UserOp was " + why + ", so the same signed UserOp was handed to bundler " + (next + 1) + "; no new key slot was used.");
      return null;
    }
    if (this.selfBundler && !c.selfTried) {
      c.selfTried = true;
      try {
        const r = await this.selfBundleOp(a, key, signed);
        c.notes.push("This UserOp was " + why + ", so it was self-bundled unchanged from " + this.selfBundler.address + "; no new key slot was used.");
        return r;
      } catch (e) {
        c.notes.push("Self-bundling the stuck UserOp failed (" + (e instanceof Error ? e.message : String(e)) + ").");
      }
    }
    return null;
  }

  /** R5: self-bundles this exact signed op and reads its own outcome (UserOperationEvent) from the chain. */
  private async selfBundleOp(a: AccountRecord, key: KeyRecord, signed: { op: UserOperationV07; q: number; hash: Hex }): Promise<Pick<SendResult, "status" | "txHash" | "blockNumber">> {
    if (!this.selfBundler) return fail("BUNDLER", "no self-bundle account is set");
    if ((await this.chain.leafUsage(a.address, BigInt(key.epoch), [signed.q]))[0]) fail("BUNDLER", "leaf " + signed.q + " is already used on chain; nothing was self-bundled");
    const tx = await this.selfBundler.submit(signed.op);
    // R5 review (MED-6): included only when this wallet's own transaction succeeded and the chain shows this exact
    // userOpHash on the leaf. Anything else is reported, never assumed.
    const c = await this.confirmOnChain(a, key, signed);
    if (c.owner === "ours" && tx.success) return { status: c.success ? "included" : "reverted", txHash: tx.txHash, blockNumber: c.blockNumber };
    if (c.owner === "ours") return { status: c.success ? "included" : "reverted", blockNumber: c.blockNumber };
    if (c.owner === "foreign") {
      await this.flagForeign(a.address, key.epoch, [], {}, [signed.q]);
      return fail("FOREIGN_SIGNER", "self-bundle transaction " + tx.txHash + " " + (tx.success ? "landed" : "reverted") + ", and " + FOREIGN_WARNING([signed.q]));
    }
    if (c.owner === "unverified") {
      await this.markUnverified(a.address, key.epoch, [signed.q]);
      return fail("BUNDLER", "self-bundle transaction " + tx.txHash + " " + (tx.success ? "landed" : "reverted") + " and the key slot is used, but the chain logs could not confirm it was this UserOp (" + c.why + "); it is kept pending and ordinary sends pause until it is confirmed");
    }
    return fail("BUNDLER", "self-bundle transaction " + tx.txHash + " " + (tx.success ? "landed" : "reverted") + " but the UserOp's leaf is still unused");
  }

  /**
   * R5: after every bundler refused a stored rotation op, ask the chain whether it would accept that op now. If it would,
   * the refusal is censorship (or bundler policy) and a new op would be refused too: self-bundle it if configured,
   * otherwise refuse to sign (refuse). If the chain refuses it as well, or the refusal is about fees, a new op is fine.
   */
  private async censorCheck(a: AccountRecord, key: KeyRecord, signed: { op: UserOperationV07; q: number; hash: Hex }, e: unknown, mode: string): Promise<{ result?: SendResult; refuse?: string; note?: string }> {
    if (!(e instanceof BundlerRejection) && !(e instanceof Error && AA_REASON.test(e.message))) return {};
    if (/fee|gas ?price|underpriced/i.test(e.message) && !AA_REASON.test(e.message)) return {};
    if (!this.chain.simulateHandleOps) return {};
    let sim: { ok: true } | { ok: false; reason: string };
    try { sim = await this.chain.simulateHandleOps(signed.op); } catch (x) {
      return { refuse: "every bundler refused the earlier signed " + mode + " on leaf " + signed.q + ", and the chain could not be asked whether it would accept it (" + (x instanceof Error ? x.message : String(x)) + "). No new key slot was used; retry." };
    }
    if (!sim.ok) return { note: "the chain refuses it too: " + sim.reason };
    const base = "every bundler refused the earlier signed " + mode + " on leaf " + signed.q + ", but the chain would accept it right now: the bundlers are likely censoring it.";
    if (this.selfBundler) {
      try {
        const r = await this.selfBundleOp(a, key, signed);
        return { result: { userOpHash: signed.hash, leaf: signed.q, epoch: key.epoch, deployedAccount: false, rebroadcast: true, ...r, warning: base + " It was self-bundled unchanged from " + this.selfBundler.address + "; no new key slot was used." } };
      } catch (x) {
        return { refuse: base + " Self-bundling failed (" + (x instanceof Error ? x.message : String(x)) + "). No new key slot was used." };
      }
    }
    return { refuse: base + " No new key slot was used. Add another bundler URL or a self-bundle account, then retry." };
  }

  /**
   * R5: resend this wallet's signed ordinary UserOps that have not landed, byte for byte, through every configured
   * bundler (then self-bundling when set), instead of signing new ones on fresh leaves. Ops whose leaf is used on chain,
   * that belong to an older key, or whose charge the owner released are dropped. Never signs.
   */
  async resendPending(accountId: string, userOpHash?: Hex): Promise<SendResult[]> {
    const a = this.acct(accountId);
    return withLock("account:" + a.address, async () => {
      const { key } = await this.reconcile(a);
      const root = rootKey(key);
      const all = await loadPendingOps(this.storage, root);
      const want = userOpHash?.toLowerCase();
      const mine = all.filter((o) => o.epoch === key.epoch && (!want || o.hash === want));
      const drop: Hex[] = all.filter((o) => o.epoch !== key.epoch).map((o) => o.hash);
      const out: SendResult[] = [];
      if (mine.length) {
        const used = await this.chain.leafUsage(a.address, BigInt(key.epoch), mine.map((o) => o.leaf));
        if (used.length !== mine.length) fail("CHAIN", "incomplete leaf usage reply");
        const held = await this.readPending(a.address);
        const l = await this.session().leaves.load(root);
        for (const [i, o] of mine.entries()) {
          if (used[i] || !held.some((p) => p.hash === o.hash)) { drop.push(o.hash); continue; }
          if (l.status !== "ok" || !this.storedOpValid(key, l.state.signed, a.address, o)) continue;
          out.push(await this.submitAndWait(a, key, { op: o.op, q: o.leaf, hash: o.hash }, !!o.op.factory, undefined, { prefund: 0n, value: 0n }, true));
        }
      }
      if (drop.length) await deletePendingOp(this.storage, root, drop);
      return out;
    });
  }

  /** R5: a stored op may be resent only if it is exactly what this wallet bound to that leaf and its signature verifies. */
  private storedOpValid(key: KeyRecord, signed: Record<number, string>, sender: Address, o: StoredPendingOp): boolean {
    if (!eqHex(o.op.sender, sender) || o.op.nonce !== nonceForLeaf(BigInt(key.epoch), o.leaf) || o.op.maxFeePerGas <= 0n) return false;
    if (signed[o.leaf] !== o.hash.slice(2)) return false;
    if ((userOpHash({ ...o.op, signature: "0x" }, this.chainId, ENTRYPOINT_V07).toLowerCase() as Hex) !== o.hash) return false;
    const pk = { lmsType: WALLET_LMS.type, lmotsType: WALLET_LMOTS.type, I: hexToBytes(key.I.slice(2)), root: hexToBytes(key.root.slice(2)) };
    try { return lmsVerify(pk, hexToBytes(o.hash.slice(2)), hexToBytes(o.op.signature.slice(2))); } catch { return false; }
  }

  // ---------------------------------------------------------------- rotation

  private async ensurePendingKey(a: AccountRecord): Promise<KeyRecord> {
    const s = this.session();
    const existing = a.keys.find((k) => k.status === "pending");
    if (existing) return existing;
    const active = a.keys.find((k) => k.status === "active")!;
    const { key, tree } = this.newKey(active.epoch + 1);
    key.status = "pending";
    await s.leaves.init(rootKey(key), key.epoch);
    a.keys.push(key);
    s.trees.set(rootKey(key), tree);
    s.synced.add(rootKey(key));
    s.data.keysChangedAt = now();
    await this.persistVault();
    return key;
  }

  /**
   * Generates (once) and persists the next key, and reports where the delayed on-chain rotation stands.
   * Safe to call any time; it never sends anything.
   */
  async planRotation(id: string): Promise<RotationPlan> {
    const a = this.acct(id);
    const { cs } = await this.reconcile(a);
    const pending = await this.ensurePendingKey(a);
    const active = a.keys.find((k) => k.status === "active")!;
    const st = await this.getLeafStatus(id);
    let phase: RotationPhase = "not-proposed";
    let executeAfter: number | undefined;
    if (cs.pending) {
      executeAfter = cs.pending.executeAfter;
      const ours = eqHex(cs.pending.root, pending.root) && eqHex(cs.pending.I, pending.I);
      if (!ours) phase = cs.pending.executeAfter === 0 ? "foreign-half-pending" : "foreign-pending";
      else if (cs.pending.executeAfter === 0) phase = "half-pending";
      else phase = (await this.chain.latestTimestamp()) >= cs.pending.executeAfter ? "ready" : "proposed";
    }
    const when = executeAfter ? new Date(executeAfter * 1000).toISOString() : "";
    const summary =
      phase === "foreign-pending" ? "WARNING: a rotation to a key this wallet does not hold is pending on chain (finalizable after " + when + "). Someone else may hold your key: cancel it now with cancelRotation."
      : phase === "ready" ? "The new key's delay is over: run executeRotation to activate it."
      : phase === "proposed" ? "Rotation proposed; the new key can be activated after " + when + "."
      : phase === "half-pending" ? "Your rotation was recorded but its delay never started, so it can never activate. Cancel it with cancelRotation, then propose again."
      : phase === "foreign-half-pending" ? "WARNING: a rotation to a key this wallet does not hold is recorded on chain (its delay has not started). Someone else may hold your key: cancel it now with cancelRotation."
      : st.mustRotate ? "All " + NORMAL_LEAVES + " ordinary one-time keys are used: rotate now (only key management is possible)."
      : st.urgent ? "ROTATE NOW: " + st.used + " of " + st.total + " one-time keys used and only " + st.remaining + " ordinary sends left. Propose a rotation now; it activates after the security delay."
      : st.warn ? st.used + " of " + st.total + " one-time keys used. Propose a rotation now; it activates after the security delay."
      : st.used + " of " + st.total + " one-time keys used. No rotation needed yet.";
    return {
      accountId: a.id, address: a.address, currentEpoch: active.epoch, nextEpoch: pending.epoch, newI: pending.I, newRoot: pending.root,
      used: st.used, total: st.total, remaining: st.remaining, warn: st.warn, urgent: st.urgent, mustRotate: st.mustRotate, backupStale: st.backupStale,
      recommended: st.warn || st.mustRotate || phase === "foreign-pending" || phase === "foreign-half-pending" || phase === "half-pending" || phase === "ready",
      summary, phase, executeAfter, onchainLeavesUsed: cs.leavesUsed,
    };
  }

  /**
   * Drives the PQAccountV2 delayed rotation one step: propose (current key) -> wait securityDelay -> finalize
   * (signed by the new key at epoch + 1). There is no immediate path: every key change waits the security delay
   * (PQAccountV2.1 removed rotateKeyEmergency). Refuses while the newest backup predates the new key, because
   * after the rotation an older backup can no longer control the account (allowStaleBackup overrides).
   */
  async executeRotation(id: string, opts: { allowStaleBackup?: boolean; allowNewLeaf?: boolean } = {}): Promise<RotationResult> {
    const a = this.acct(id);
    if (opts && typeof opts === "object" && "emergency" in opts) fail("INVALID_INPUT", "emergency rotation no longer exists (removed in PQAccountV2.1); every rotation is delayed: propose, wait, finalize");
    const plan = await this.planRotation(id);
    if (plan.backupStale && !opts.allowStaleBackup) fail("BACKUP_REQUIRED", "export a new backup first: it must contain the new key before the rotation runs");
    const out = (phase: RotationResult["phase"], send?: SendResult, executeAfter?: number): RotationResult =>
      ({ phase, send, txHash: send?.txHash, userOpHash: send?.userOpHash, executeAfter, newEpoch: plan.nextEpoch, newRoot: plan.newRoot });
    const settle = async (send: SendResult, phase: RotationResult["phase"]) => {
      if (send.status === "reverted") fail("CHAIN", "the rotation UserOp was included but reverted" + (send.reason ? ": " + send.reason : ""));
      if (send.status === "included" && phase === "finalized") {
        const { key } = await this.reconcile(a);
        if (!eqHex(key.root, plan.newRoot)) fail("KEY_MISMATCH", "rotation was included but the chain does not show the new key");
      }
      return send;
    };
    if (plan.phase === "foreign-pending" || plan.phase === "foreign-half-pending") fail("ROTATION_PENDING_FOREIGN", "a rotation to a key this wallet does not hold is pending; call cancelRotation first");
    if (plan.phase === "half-pending") return out("half-pending", undefined, 0);
    if (plan.phase === "not-proposed") {
      const data = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "proposeKeyRotation", args: [plan.newI, plan.newRoot] });
      const sentRaw = await this.sendCall(a, data, "propose", undefined, !!opts.allowNewLeaf);
      if (sentRaw.status === "pending") {
        return { ...out("propose-pending", sentRaw), message: "the proposal was submitted but no receipt arrived yet; it is not confirmed on chain. Call executeRotation again later: it resends the same signed proposal while it can still land, instead of using another proposal leaf." };
      }
      if (sentRaw.status === "reverted") {
        // V2.2: validation records the proposal; if execution fails (e.g. out of gas) it stays half-pending.
        const { cs } = await this.reconcile(a);
        if (cs.pending && cs.pending.executeAfter === 0 && eqHex(cs.pending.root, plan.newRoot)) return out("half-pending", sentRaw, 0);
      }
      const send = await settle(sentRaw, "proposed");
      const { cs } = await this.reconcile(a);
      if (send.status === "included" && cs.pending && cs.pending.executeAfter === 0 && eqHex(cs.pending.root, plan.newRoot)) return out("half-pending", send, 0);
      return out("proposed", send, cs.pending?.executeAfter);
    }
    if (plan.phase === "proposed") return out("waiting", undefined, plan.executeAfter);
    if (accountVersionOf(a.factory) === "2.4" && await this.readFinalizeTried(a.address)) {
      fail("INVALID_INPUT", "this finalize already ran and failed, so v2.4 will not accept another try on the same proposal. Cancel the rotation, then propose again.");
    }
    const data = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "finalizeKeyRotation", args: [plan.newRoot] });
    // N-01: a finalize is always sent alone, as its own single-op submission; this core never batches UserOps.
    // A cancel by the current key anywhere in the same bundle clears the proposal before the finalize executes,
    // so the finalize reverts and its leaf of the new key is spent.
    const sent = await this.sendCall(a, data, "finalize", undefined, !!opts.allowNewLeaf);
    if (sent.status === "pending") {
      return { ...out("finalize-pending", sent, plan.executeAfter), message: "the finalize was submitted but no receipt arrived yet; the new key is not confirmed active. Check again later." };
    }
    // Check the receipt and the chain: keyEpoch(), lmsRoot() and pendingKeyRotation() must show the new key.
    const cs = await this.chain.accountState(a.address);
    const active = cs.deployed && cs.epoch === BigInt(plan.nextEpoch) && !!cs.root && eqHex(cs.root, plan.newRoot) && !cs.pending;
    if (sent.status === "included" && active) {
      await this.reconcile(a);
      return out("finalized", sent, plan.executeAfter);
    }
    const why = sent.status === "reverted"
      ? "the finalize was included but reverted" + (sent.reason ? " (" + sent.reason + ")" : "")
      : "the finalize was included but the chain does not show the new key as active";
    const tried = accountVersionOf(a.factory) === "2.4" ? await this.readFinalizeTried(a.address) : false;
    const state = active ? "the new key is active now"
      : tried ? "v2.4 accepts only one included finalize per proposal, so this rotation cannot be retried. Cancel it, then propose again"
      : cs.pending ? (cs.pending.executeAfter === 0 ? "the proposal is still recorded but its delay never started; cancel it and propose again" : "the rotation is still pending")
      : "nothing is pending any more (it was cancelled, or another key is active); if it was cancelled, propose again";
    return {
      ...out("finalize-failed", sent, plan.executeAfter),
      newKeyLeafUsed: true,
      message: why + "; a leaf of the new key (epoch " + plan.nextEpoch + ", leaf " + sent.leaf + ") was used. " + state + ".",
    };
  }

  /**
   * Read-only view of the on-chain pending rotation for alerts. Never generates keys, writes or signs.
   * isOurs is false when a rotation to a key other than this wallet's planned next key is pending (foreign proposal).
   */
  async getPendingRotation(id: string): Promise<PendingRotationStatus> {
    const a = this.acct(id);
    await this.checkChain();
    const [cs, chainTime] = await Promise.all([this.chain.accountState(a.address), this.chain.latestTimestamp()]);
    const p = cs.pending;
    const planned = a.keys.find((k) => k.status === "pending");
    const isOurs = !!p && !!planned && !!planned.seed && eqHex(planned.root, p.root) && eqHex(planned.I, p.I);
    let phase: RotationPhase = "not-proposed";
    if (p) phase = !isOurs ? (p.executeAfter === 0 ? "foreign-half-pending" : "foreign-pending") : p.executeAfter === 0 ? "half-pending" : chainTime >= p.executeAfter ? "ready" : "proposed";
    return {
      accountId: a.id, address: a.address, deployed: cs.deployed, pending: !!p, halfPending: !!p && p.executeAfter === 0,
      I: p?.I ?? null, root: p?.root ?? null, executeAfter: p?.executeAfter ?? 0, isOurs, phase, chainTime,
    };
  }

  /**
   * cancelKeyRotation with the current key. Uses the next leaf wherever the counter is: a normal leaf while normal
   * leaves remain, otherwise a propose leaf. Never skips ahead to the cancel-only leaves, because the skipped propose
   * leaves would be burned for nothing. Once the counter has reached 1016 it uses the lowest cancel-only leaf that is
   * unused on chain and not signed by this wallet, even below the counter (D-01). Also cancels half-pending
   * proposals. Keeps this wallet's planned key for a re-proposal.
   */
  async cancelRotation(id: string, opts: { allowNewLeaf?: boolean } = {}): Promise<SendResult> {
    const a = this.acct(id);
    const { cs } = await this.reconcile(a);
    if (!cs.pending) fail("INVALID_INPUT", "no rotation is pending on chain");
    return this.sendCall(a, encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "cancelKeyRotation" }), "cancel", undefined, !!opts?.allowNewLeaf);
  }

  private async readFinalizeTried(address: Address): Promise<boolean> {
    const cs = await this.chain.accountState(address);
    return cs.finalizeTried === true;
  }

  // ---------------------------------------------------------------- v2.2 → v2.4 move

  /** Resume from either side of a move: the v2.2 account or the v2.4 account it created. */
  private migrationFromId(id: string): string {
    const migs = this.session().data.migrations ?? {};
    if (migs[id]) return id;
    const hit = Object.values(migs).find((m) => m.toId === id);
    return hit?.fromId ?? id;
  }

  async planMigration(fromId: string): Promise<MigrationPlan> {
    fromId = this.migrationFromId(fromId);
    const from = this.acct(fromId);
    const rec = this.session().data.migrations?.[fromId];
    const v24 = factoryByVersion("2.4");
    const to = rec ? this.session().data.accounts.find((a) => a.id === rec.toId) ?? null : null;
    const assets = await this.migrationAssets(from, to, rec);
    const remaining = assets.filter((x) => !x.done);
    const reuse = rec ? undefined : this.migrationReuseCandidate(from);
    return {
      fromId, fromAddress: from.address, fromVersion: accountVersionOf(from.factory),
      toId: to?.id ?? null, toAddress: to?.address ?? null,
      factoryReady: !!v24.address,
      status: rec?.status ?? "idle",
      assets, remaining, lastError: rec?.lastError ?? null,
      reuseCandidate: reuse && reuse.label !== from.label + " v2.4" ? { id: reuse.id, label: reuse.label, address: reuse.address } : null,
      steps: [
        "Review the v2.2 account and the assets it holds.",
        "Create a new v2.4 account. No funds move in this step.",
        "Send a small QMS amount to the new address so it can pay for its own deploy. This needs your signature on the v2.2 account.",
        "Deploy the new account with a signature from its own post-quantum key.",
        "Move each built-in token, then native QMS, each with your own signature.",
        "If a step fails, resume from the remaining assets. Nothing moves unless you confirm that step.",
      ],
    };
  }

  /** Creates the v2.4 account record. Does not deploy it and does not move funds. */
  async startMigration(fromId: string, opts: { confirm?: boolean; confirmReuse?: boolean } = {}): Promise<MigrationPlan> {
    if (opts.confirm !== true) fail("INVALID_INPUT", "creating the v2.4 account needs your confirmation; nothing was created");
    fromId = this.migrationFromId(fromId);
    const from = this.acct(fromId);
    if (accountVersionOf(from.factory) !== "2.2") fail("INVALID_INPUT", "only a v2.2 account can start this move");
    const v24 = factoryByVersion("2.4");
    if (!v24.address) fail("INVALID_INPUT", "the v2.4 factory is not deployed yet; existing v2.2 accounts keep working");
    const existing = this.session().data.migrations?.[fromId];
    if (existing) return this.planMigration(fromId);
    const reuse = this.migrationReuseCandidate(from);
    if (reuse && reuse.label !== from.label + " v2.4" && opts.confirmReuse !== true) {
      fail("INVALID_INPUT", "an existing v2.4 account named " + reuse.label + " can be reused for this move. Confirm that reuse before linking it; nothing was created");
    }
    if (reuse) {
      const s = this.session();
      (s.data.migrations ??= {})[fromId] = { fromId, toId: reuse.id, status: "created", completed: [], lastError: null, startedAt: new Date().toISOString() };
      await this.persistVault();
      return this.planMigration(fromId);
    }
    const created = await this.createAccount(from.label + " v2.4", { dailyLimitWei: from.dailyLimit, factoryVersion: "2.4" });
    const s = this.session();
    (s.data.migrations ??= {})[fromId] = { fromId, toId: created.id, status: "created", completed: [], lastError: null, startedAt: new Date().toISOString() };
    await this.persistVault();
    return this.planMigration(fromId);
  }

  /**
   * Moves one remaining asset. Each call signs with this wallet's post-quantum key for that step only.
   * A failed or partial move stays resumable.
   */
  async migrateStep(fromId: string, assetId: string, opts: { confirm?: boolean } = {}): Promise<MigrationPlan> {
    if (opts.confirm !== true) fail("INVALID_INPUT", "this move needs your confirmation; nothing was signed");
    fromId = this.migrationFromId(fromId);
    const plan = await this.planMigration(fromId);
    if (!plan.toId) fail("INVALID_INPUT", "create the v2.4 account first");
    const asset = plan.remaining.find((x) => x.id === assetId) ?? plan.assets.find((x) => x.id === assetId);
    if (!asset) fail("INVALID_INPUT", "unknown migration asset");
    if (asset!.done) return plan;
    const idx = plan.assets.findIndex((x) => x.id === assetId);
    if (plan.assets.slice(0, idx).some((x) => !x.done)) fail("INVALID_INPUT", "finish the earlier move steps first; nothing was signed");
    const rec = this.session().data.migrations![fromId]!;
    if ((asset!.kind === "token" || asset!.kind === "native") && plan.toAddress) {
      const dest = await this.chain.accountState(plan.toAddress);
      if (!dest.deployed) fail("INVALID_INPUT", "the v2.4 destination has no account code yet; nothing was signed");
    }
    // P10M-02: if this step's account still holds the signed op for this step, resend that op unchanged
    // instead of signing a new one on a fresh leaf.
    const signerId = asset!.kind === "deploy" ? plan.toId! : fromId;
    const signer = this.acct(signerId);
    const signerKey = signer.keys.find((k) => k.status === "active");
    if (signerKey) {
      const heldOps = (await loadPendingOps(this.storage, rootKey(signerKey))).filter((o) => o.epoch === signerKey.epoch && eqHex(o.op.sender, signer.address));
      if (heldOps.length) {
        const expected = this.migrationStepCallData(asset!, plan);
        const match = expected ? heldOps.find((o) => o.op.callData.toLowerCase() === expected.toLowerCase()) : undefined;
        if (match === undefined) fail("CHAIN", "a signed operation is still pending on this account. Wait for it to settle, or resend it unchanged. Nothing new was signed.");
        else {
          const resent = await this.resendPending(signerId, match.hash);
          const landed = resent.some((r) => r.userOpHash === match.hash && r.status === "included");
          const progressed = await this.planMigration(fromId);
          const nowDone = progressed.assets.find((x) => x.id === asset!.id)?.done === true;
          if (!landed && !nowDone) {
            rec.status = "failed";
            rec.lastError = "the earlier signed operation for this move is not confirmed yet; it was resent unchanged and no new leaf was spent";
            await this.persistVault();
            fail("CHAIN", rec.lastError);
          }
          rec.completed = [...new Set([...rec.completed, asset!.id])];
          rec.lastError = null;
          const after = await this.planMigration(fromId);
          rec.status = after.remaining.length ? "partial" : "done";
          await this.persistVault();
          const resentPlan = await this.planMigration(fromId);
          const resentSend = resent.find((r) => r.userOpHash === match.hash) ?? resent[0];
          return resentSend ? { ...resentPlan, lastSend: resentSend } : resentPlan;
        }
      }
    }
    let sent: SendResult | null = null;
    try {
      if (asset!.kind === "seed") {
        const amount = BigInt(asset!.amountWei);
        const from = this.acct(fromId);
        const to = this.acct(plan.toId!);
        const deployed = (await this.chain.accountState(to.address)).deployed;
        let toBal = 0n;
        try { toBal = this.chain.accountFunds ? (await this.chain.accountFunds(to.address)).balance : 0n; } catch { toBal = 0n; }
        let fromBal = 0n;
        try { fromBal = this.chain.accountFunds ? (await this.chain.accountFunds(from.address)).balance : 0n; } catch { fromBal = 0n; }
        const seedNeed = !deployed && toBal < MIGRATION_DEPLOY_SEED_WEI ? MIGRATION_DEPLOY_SEED_WEI - toBal : 0n;
        const seedAvail = fromBal > MIGRATION_GAS_RESERVE_WEI ? fromBal - MIGRATION_GAS_RESERVE_WEI : 0n;
        const qms = (v: bigint) => {
          const whole = v / 10n ** 18n;
          const frac = (v % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
          return frac ? whole.toString() + "." + frac : whole.toString();
        };
        if (seedNeed > 0n && seedAvail < seedNeed) {
          const need = seedNeed + MIGRATION_GAS_RESERVE_WEI;
          fail("INSUFFICIENT_FUNDS", "this account needs " + qms(need) + " QMS to start the move: " + qms(seedNeed) + " QMS to seed the v2.4 deploy, plus " + qms(MIGRATION_GAS_RESERVE_WEI) + " QMS kept as the reserve. It has " + qms(fromBal) + " QMS. Network fees can make the amount needed higher. Nothing was signed");
        }
        if (amount === 0n) fail("INSUFFICIENT_FUNDS", "this account needs " + qms(MIGRATION_DEPLOY_SEED_WEI + MIGRATION_GAS_RESERVE_WEI) + " QMS to start the move: " + qms(MIGRATION_DEPLOY_SEED_WEI) + " QMS to seed the v2.4 deploy, plus " + qms(MIGRATION_GAS_RESERVE_WEI) + " QMS kept as the reserve. Network fees can make the amount needed higher. Nothing was signed");
        sent = await this.buildAndSend({ accountId: fromId, to: plan.toAddress!, valueWei: amount });
      } else if (asset!.kind === "deploy") {
        sent = await this.buildAndSend({ accountId: plan.toId!, to: plan.fromAddress, valueWei: 0n });
      } else if (asset!.kind === "token") {
        const amount = BigInt(asset!.amountWei);
        if (amount > 0n) sent = await this.buildAndSend({ accountId: fromId, to: asset!.token!, valueWei: 0n, data: encodeErc20Transfer(plan.toAddress!, amount) });
      } else {
        const amount = BigInt(asset!.amountWei);
        if (amount > 0n) sent = await this.buildAndSend({ accountId: fromId, to: plan.toAddress!, valueWei: amount });
      }
      if (sent && sent.status !== "included") fail("CHAIN", "this migration step was signed but is not confirmed on chain (" + sent.status + "). Resume later; the same signed operation is reused and no new leaf is spent.");
      rec.completed = [...new Set([...rec.completed, asset!.id])];
      rec.lastError = null;
      rec.status = "partial";
    } catch (e) {
      rec.status = "failed";
      rec.lastError = e instanceof Error ? e.message : String(e);
      await this.persistVault();
      if (sent && e !== null && typeof e === "object") (e as { lastSend?: SendResult }).lastSend = sent;
      throw e;
    }
    const next = await this.planMigration(fromId);
    rec.status = next.remaining.length ? "partial" : "done";
    await this.persistVault();
    const donePlan = await this.planMigration(fromId);
    return sent ? { ...donePlan, lastSend: sent } : donePlan;
  }

  /** Free v2.4 account this move can reuse when no migration record exists. */
  private migrationReuseCandidate(from: AccountRecord): AccountRecord | undefined {
    const linked = new Set(Object.values(this.session().data.migrations ?? {}).map((m) => m.toId));
    const free = this.session().data.accounts.filter((a) => accountVersionOf(a.factory) === "2.4" && !linked.has(a.id));
    return free.find((a) => a.label === from.label + " v2.4") ?? (free.length === 1 ? free[0] : undefined);
  }

  /** Calldata the given migration step signs, so a pending retry can recognise the stored operation. */
  private migrationStepCallData(asset: MigrationAsset, plan: MigrationPlan): Hex | null {
    if (!plan.toAddress) return null;
    if (asset.kind === "seed") {
      const amount = BigInt(asset.amountWei);
      if (amount === 0n) return null;
      return encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: [plan.toAddress, amount, "0x"] });
    }
    if (asset.kind === "deploy") return encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: [plan.fromAddress, 0n, "0x"] });
    if (asset.kind === "token") {
      const amount = BigInt(asset.amountWei);
      if (amount === 0n || !asset.token) return null;
      return encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: [asset.token, 0n, encodeErc20Transfer(plan.toAddress, amount)] });
    }
    const amount = BigInt(asset.amountWei);
    if (amount === 0n) return null;
    return encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: [plan.toAddress, amount, "0x"] });
  }

  private async migrationAssets(from: AccountRecord, to: AccountRecord | null, rec: MigrationRecord | undefined): Promise<MigrationAsset[]> {
    const done = new Set(rec?.completed ?? []);
    const assets: MigrationAsset[] = [];
    if (to) {
      const deployed = (await this.chain.accountState(to.address)).deployed;
      let toBal = 0n;
      try { toBal = this.chain.accountFunds ? (await this.chain.accountFunds(to.address)).balance : 0n; } catch { toBal = 0n; }
      let fromBal = 0n;
      try { fromBal = this.chain.accountFunds ? (await this.chain.accountFunds(from.address)).balance : 0n; } catch { fromBal = 0n; }
      const seedNeed = !deployed && toBal < MIGRATION_DEPLOY_SEED_WEI ? MIGRATION_DEPLOY_SEED_WEI - toBal : 0n;
      const seedAvail = fromBal > MIGRATION_GAS_RESERVE_WEI ? fromBal - MIGRATION_GAS_RESERVE_WEI : 0n;
      const seedAmt = seedNeed < seedAvail ? seedNeed : seedAvail;
      if (!deployed) {
        const seedDone = done.has("seed") || seedNeed === 0n;
        assets.push({ id: "seed", kind: "seed", symbol: "QMS for deploy", amountWei: seedAmt.toString(), done: seedDone, ...(!seedDone && seedAvail < seedNeed ? { seedShortfall: { requiredWei: (seedNeed + MIGRATION_GAS_RESERVE_WEI).toString(), seedWei: seedNeed.toString(), reserveWei: MIGRATION_GAS_RESERVE_WEI.toString() } } : {}) });
      }
      assets.push({ id: "deploy", kind: "deploy", symbol: "Deploy v2.4", amountWei: "0", done: deployed || done.has("deploy") });
    }
    for (const t of BUILTIN_TOKENS) {
      let bal = 0n;
      try { bal = this.chain.tokenBalance ? await this.chain.tokenBalance(from.address, t.address) : 0n; } catch { bal = 0n; }
      if (bal === 0n && !done.has("token:" + t.symbol)) continue;
      assets.push({ id: "token:" + t.symbol, kind: "token", symbol: t.symbol, token: t.address, amountWei: bal.toString(), done: done.has("token:" + t.symbol) || bal === 0n });
    }
    let native = 0n;
    try { native = this.chain.accountFunds ? (await this.chain.accountFunds(from.address)).balance : 0n; } catch { native = 0n; }
    const movable = native > MIGRATION_GAS_RESERVE_WEI ? native - MIGRATION_GAS_RESERVE_WEI : 0n;
    assets.push({ id: "native", kind: "native", symbol: "QMS", amountWei: movable.toString(), done: done.has("native") || movable === 0n });
    return assets;
  }

  // ---------------------------------------------------------------- backup

  /** Encrypted backup of every account's live keys (active and pending) plus leaf counters. The only recovery path. */
  /**
   * Sealed with the vault's 12-word recovery phrase when secret is omitted (or is a valid phrase); a legacy custom
   * backup passphrase must pass checkPassphrase.
   */
  async exportBackup(secret?: string): Promise<string> {
    const s = this.session();
    const phrase = secret === undefined ? await this.storedRecoveryPhrase() : normalizeRecoveryPhrase(secret);
    if (secret === undefined && !phrase) fail("INVALID_INPUT", "create a recovery phrase first (createRecoveryPhrase)");
    if (!phrase) {
      const c = checkPassphrase(secret);
      if (!c.ok) fail("WEAK_PASSPHRASE", "backup passphrase too weak: " + c.problems.join("; "));
    }
    const pass = phrase ?? secret!;
    const leaves: Record<string, LeafSnapshot> = {};
    const rotops: Record<string, unknown[]> = {};
    const pendops: Record<string, unknown[]> = {};
    const pending: Record<string, unknown[]> = {};
    for (const a of s.data.accounts) for (const k of a.keys) {
      if (k.status === "retired" && !k.seed) continue;
      const l = await s.leaves.load(rootKey(k));
      // R5 review (MED-5): a backup of damaged records would restore without bindings; refuse instead.
      if (l.status !== "ok") fail("LEAF_STATE", "the one-time-key records of a key are " + l.status + " (" + l.detail + "); run recoverLeafState before exporting a backup");
      const signed: Record<string, string> = {};
      for (const [q, m] of Object.entries(l.state?.signed ?? {})) signed[q] = m;
      leaves[k.root] = { next: l.state?.next ?? 0, signed };
      // R5-2: signed rotation ops (and write-ahead records) travel with the leaf journal that binds them.
      const ops = await loadRotationOps(this.storage, rootKey(k));
      if (ops.length) rotops[k.root] = rotationOpsToJson(ops);
      // R5 integration: signed ordinary ops that have not settled travel too, so a restored device can resend them
      // unchanged (resendPending) instead of the owner signing again on a fresh leaf while the old op may still land.
      const pops = await loadPendingOps(this.storage, rootKey(k));
      if (pops.length) pendops[k.root] = pendingOpsToJson(pops);
    }
    for (const a of s.data.accounts) {
      // ...and the charges they hold against the account's funds, so the restored prefund check still counts them.
      const list = await this.readPending(a.address).catch((e) => { if (e instanceof CoreError && e.code === "LOCKED") throw e; return [] as PendingCharge[]; });
      if (list.length) pending[a.address] = JSON.parse(encodeLedger(list)).items;
    }
    const at = now();
    const data: VaultData = {
      v: 1, keysChangedAt: s.data.keysChangedAt, lastBackupAt: at, leaves, bv: BACKUP_FORMAT, ...(Object.keys(rotops).length ? { rotops } : {}),
      ...(Object.keys(pendops).length ? { pendops } : {}), ...(Object.keys(pending).length ? { pending } : {}),
      peers: [await this.installId(), ...(s.data.peers ?? [])].slice(0, 16),
      ...(s.data.migrations && Object.keys(s.data.migrations).length ? { migrations: s.data.migrations } : {}),
      accounts: s.data.accounts.map((a) => ({ ...a, keys: a.keys.filter((k) => k.status !== "retired" || k.epoch === 0 || !!k.seed).map((k) => ({ ...k })) })),
    };
    const pt = encodeVault(data);
    try {
      const { envelope, dek } = await sealNew("qms-pq-backup", pass, pt, { app: "qms-pq-wallet", chainId: this.chainId, writeCounter: 1, updatedAt: at }, this.kdf, this.onKdfProgress);
      zeroize(dek);
      s.data.lastBackupAt = at;
      await this.persistVault();
      return serializeEnvelope(envelope);
    } finally { zeroize(pt); }
  }

  /**
   * Restores a backup sealed with a 12-word recovery phrase (or a legacy backup passphrase). With no vault yet, it becomes
   * a new vault under opts.password (legacy callers: under the backup secret itself); otherwise the vault must
   * be unlocked and the backup is merged in. Every account is checked on chain first (fails closed if the chain is
   * unreachable): the leaf counter moves to max(backup, local, highest used on chain + 1) + safety margin.
   */
  async importBackup(blob: string, secret: string, opts: { password?: string } = {}): Promise<ImportResult> {
    if (typeof blob !== "string" || typeof secret !== "string") fail("INVALID_INPUT", "backup and recovery phrase must be strings");
    if (opts.password !== undefined && typeof opts.password !== "string") fail("INVALID_INPUT", "password must be a string");
    // A 12-word recovery phrase is matched however it was typed (case, spacing); anything else is a legacy passphrase.
    let phrase = normalizeRecoveryPhrase(secret);
    let pass = phrase ?? secret;
    const asBackupError = (e: unknown): never => {
      if (e instanceof CoreError && (e.code === "CORRUPTED" || e.code === "BAD_PASSPHRASE")) throw new CoreError("BAD_BACKUP", "backup rejected: " + e.message);
      throw e;
    };
    try { parseEnvelope(blob, "qms-pq-backup"); } catch (e) { asBackupError(e); }
    const hasVault = await this.hasVault();
    if (hasVault && this.isLocked()) fail("LOCKED", "unlock the existing vault before importing into it");
    if (!hasVault && opts.password !== undefined) {
      const c = checkPassword(opts.password);
      if (!c.ok) fail("WEAK_PASSPHRASE", "password too weak to protect a new vault: " + c.problems.join("; "));
    }
    let backup: VaultData;
    try {
      const { envelope, dek, plaintext } = await openWithPass(blob, "qms-pq-backup", pass, this.onKdfProgress);
      zeroize(dek);
      try {
        if (envelope.meta.chainId !== this.chainId) fail("CORRUPTED", "backup belongs to another chain");
        backup = decodeVault(plaintext, { allowLeaves: true });
      } finally { zeroize(plaintext); }
    } catch (e) {
      // W1-02: older builds sealed with the passphrase as typed. A legacy passphrase that happens to be a valid
      // 12-word phrase with capitals fails as the lower-cased phrase; retry it as typed before rejecting.
      if (!phrase || secret === phrase) return asBackupError(e);
      try {
        const { envelope, dek, plaintext } = await openWithPass(blob, "qms-pq-backup", secret, this.onKdfProgress);
        zeroize(dek);
        try {
          if (envelope.meta.chainId !== this.chainId) fail("CORRUPTED", "backup belongs to another chain");
          backup = decodeVault(plaintext, { allowLeaves: true });
        } finally { zeroize(plaintext); }
        phrase = null;
        pass = secret;
      } catch (e2) { return asBackupError(e2); }
    }
    const backupLedgers = new Map<Address, PendingCharge[]>();
    for (const [addr, items] of Object.entries(backup.pending ?? {})) {
      const list = decodeLedger(JSON.stringify({ v: 1, items }));
      if (!list) { for (const a of backup.accounts) for (const k of a.keys) zeroize(k.seed); fail("BAD_BACKUP", "backup rejected: its pending-send section is invalid"); }
      backupLedgers.set(getAddress(addr), list!);
    }
    if (backup.migrations) {
      for (const m of Object.values(backup.migrations)) {
        const from = backup.accounts.find((a) => a.id === m.fromId);
        const to = backup.accounts.find((a) => a.id === m.toId);
        const first = to?.keys.find((k) => k.epoch === 0);
        const derived = !!to && !!first && predictAccountAddress(first.I, first.root, BigInt(to.dailyLimit), BigInt(to.salt), getAddress(to.factory)) === getAddress(to.address);
        if (!from || !to || accountVersionOf(from.factory) !== "2.2" || accountVersionOf(to.factory) !== "2.4" || !derived) {
          for (const a of backup.accounts) for (const k of a.keys) zeroize(k.seed);
          fail("BAD_BACKUP", "backup rejected: the migration target is not a v2.4 account derived from this wallet");
        }
      }
    }

    await this.checkChain();
    const plans: { a: AccountRecord; active: KeyRecord; cs: AccountChainState; maxUsed: number; backupNext: number; scans: Map<string, number>; usages: Map<string, boolean[]> }[] = [];
    const skipped: ImportResult["skipped"] = [];
    for (const a of backup.accounts) {
      const cs = await this.chain.accountState(a.address);
      let active: KeyRecord | undefined;
      if (!cs.deployed) active = a.keys.find((k) => k.epoch === 0 && k.seed);
      else active = a.keys.find((k) => k.seed && eqHex(k.root, cs.root) && eqHex(k.I, cs.I) && BigInt(k.epoch) === cs.epoch);
      if (!active) { skipped.push({ address: a.address, reason: "the backup does not hold the key the chain currently trusts for this account" }); continue; }
      // Every key that can still sign (active, pending, any newer one) is checked on chain before anything is written.
      const scans = new Map<string, number>();
      const usages = new Map<string, boolean[]>();
      for (const k of a.keys) if (k.seed && k.epoch >= active.epoch) {
        const u = await this.scanUsage(a.address, k.epoch);
        usages.set(k.root, u);
        scans.set(k.root, u.lastIndexOf(true));
        // R-01: a restore must not move the counter past a large usage report that no event backs up. Checked before
        // anything is written, so a refused import leaves the vault as it was.
        await this.assertChainJumpProven(a.address, k.epoch, u, backup.leaves?.[k.root]?.next ?? 0);
      }
      plans.push({ a, active, cs, maxUsed: scans.get(active.root)!, backupNext: backup.leaves?.[active.root]?.next ?? 0, scans, usages });
    }

    if (!hasVault) {
      const vaultPass = opts.password ?? pass;
      if (opts.password === undefined) {
        const c = checkPassphrase(pass);
        if (!c.ok) fail("WEAK_PASSPHRASE", "backup passphrase too weak to protect a new vault: " + c.problems.join("; "));
      }
      await withLock("vault", async () => {
        if (await this.storage.get(STORAGE_KEYS.vault)) fail("VAULT_EXISTS", "a vault appeared while importing");
        await this.createVaultWith(vaultPass, { v: 1, accounts: [], keysChangedAt: null, lastBackupAt: null, installId: bytesToHex(randomBytes(16)) });
      });
    }
    const s = this.session();
    const imported: ImportResult["imported"] = [];
    const restoredIds = new Map<string, string>();
    for (const p of plans) {
      const existing = s.data.accounts.find((x) => x.address === p.a.address);
      let rec: AccountRecord;
      if (existing) {
        const byRoot = new Map(existing.keys.map((k) => [k.root, k] as const));
        for (const k of p.a.keys) {
          const e = byRoot.get(k.root);
          if (!e) byRoot.set(k.root, k);
          else if (!e.seed && k.seed) e.seed = k.seed;
          else zeroize(k.seed);
        }
        existing.keys = [...byRoot.values()];
        rec = existing;
        s.data.keysChangedAt = now();
      } else {
        rec = { ...p.a, id: s.data.accounts.some((x) => x.id === p.a.id) ? bytesToHex(randomBytes(16)) : p.a.id };
        s.data.accounts.push(rec);
      }
      restoredIds.set(p.a.id, rec.id);
      const active = rec.keys.find((k) => k.root === p.active.root)!;
      setStatuses(rec.keys, active);
      rec.keys = rec.keys.filter((k) => k.seed || k.epoch === 0);
      // QMS-02: every seeded key (active and pending alike) moves to max(backup, local, chain + 1) + margin + random
      // skip, keeping the backup's leaf bindings. Only a key with no history anywhere starts at 0.
      let st: LeafState | null = null;
      let gapInfo = { skippedLeaves: 0, blockedProposeLeaves: [] as number[], blockedCancelLeaves: [] as number[] };
      const signedByEpoch = new Map<number, Record<number, string>>();
      for (const k of rec.keys) {
        if (!k.seed || k.status === "retired") continue;
        const root = rootKey(k);
        const snap = backup.leaves?.[k.root];
        const local = await s.leaves.load(root);
        const chainUsage = p.usages.get(k.root) ?? (k.epoch >= p.active.epoch ? await this.scanUsage(rec.address, k.epoch) : null);
        const anyMax = chainUsage ? chainUsage.lastIndexOf(true) : -1;
        if (!snap && local.status === "missing" && anyMax < 0) { await s.leaves.init(root, k.epoch); s.synced.add(root); continue; }
        // B-08 (R5 integration): only used ordinary leaves move the ordinary counter. Used propose and cancel-only leaves
        // are tracked by their bindings and their own chain scans, so a restore never ends ordinary sends early.
        const chainMax = chainUsage ? normalMaxUsed(chainUsage) : -1;
        const base = Math.max(snap?.next ?? 0, local.state?.next ?? 0, chainMax + 1) + this.margin;
        let want = base + randomSkip(this.restoreSkipSpan, base);
        if (want > CANCEL_ONLY_LEAVES_START && k.epoch === p.active.epoch && chainUsage && anyMax >= 0) want = this.keepCancelLeaves(want, chainUsage);
        // R5 review (HIGH-1): every stored op (the backup's and this device's) binds its leaf, so a leaf whose op has not
        // landed is never treated as free; two different hashes for one leaf make it CONFLICT.
        const theirRot = rotationOpsFromJson(backup.rotops?.[k.root]).filter((o) => o.epoch === k.epoch && eqHex(o.op.sender, rec.address));
        const theirPend = pendingOpsFromJson(backup.pendops?.[k.root]).filter((o) => o.epoch === k.epoch && eqHex(o.op.sender, rec.address));
        const merge: Record<string, string> = { ...(snap?.signed ?? {}) };
        const bindOp = (q: number, h: string) => { merge[q] = merge[q] === undefined || merge[q] === h ? h : CONFLICT; };
        for (const o of [...theirRot, ...theirPend]) bindOp(o.leaf, o.hash.slice(2));
        for (const [q, h] of Object.entries(await this.storedBindings(root, k.epoch, rec.address))) bindOp(Number(q), h);
        // Unmined-signature gap: ops signed after this backup was made, never mined, are invisible once storage is
        // gone. Skip RECOVERY_LEAF_GAP ordinary leaves past the highest one seen anywhere, and block every propose or
        // cancel-only slot that no surviving record binds.
        const hi = this.highestOrdinarySeen(chainUsage, Math.max(snap?.next ?? 0, local.state?.next ?? 0), merge);
        want = Math.max(want, hi + 1 + RECOVERY_LEAF_GAP);
        const priorLocal = local.state?.signed ?? {};
        const blockedHere = this.blockUnprovenSpecial(merge, chainUsage, priorLocal);
        const ff = await s.leaves.fastForward(root, k.epoch, want, merge);
        signedByEpoch.set(k.epoch, ff.signed);
        // R5 integration: the backup's unsettled ordinary ops, only those the merged journal binds.
        if (theirPend.length) await withLock("account:" + rec.address, () => mergeStoredPendingOps(this.storage, root, theirPend, ff.signed));
        // R5-2: merge the backup's stored rotation ops (union per leaf, only those the merged journal binds).
        if (theirRot.length) await updateRotationOps(this.storage, root, (mine) => mergeRotationOps(mine, theirRot, ff.signed));
        // R5-1: leaves used on chain that neither this install nor the backup bound were signed elsewhere (for example
        // the old device after this backup was made): flag them, so ordinary sends wait for the owner to confirm.
        const usage = p.usages.get(k.root);
        if (usage) await this.flagForeign(rec.address, k.epoch, usage, ff.signed);
        s.synced.add(root);
        if (k.root === p.active.root) {
          st = ff;
          gapInfo = { skippedLeaves: Math.max(0, Math.min(ff.next, NORMAL_LEAVES) - (hi + 1)), blockedProposeLeaves: blockedHere.filter((q) => q < CANCEL_ONLY_LEAVES_START), blockedCancelLeaves: blockedHere.filter((q) => q >= CANCEL_ONLY_LEAVES_START) };
        }
      }
      if (!st) fail("LEAF_STATE", "the active key's leaf state was not restored");
      // R5 integration: the backup's held charges come back if the merged journal binds their leaf to their hash, so the
      // prefund check keeps counting sends that may still land. A local record that fails authentication is left alone.
      const theirs = (backupLedgers.get(rec.address) ?? []).filter((c) => signedByEpoch.get(Number(c.epoch))?.[c.leaf] === c.hash.slice(2));
      if (theirs.length) {
        await withLock("account:" + rec.address, async () => {
          const mine = await this.readPending(rec.address).catch((e) => { if (e instanceof CoreError && e.code === "LOCKED") throw e; return null; });
          if (!mine) return;
          const add = theirs.filter((c) => !mine.some((m) => m.hash === c.hash));
          if (add.length) await this.writePending(rec.address, [...mine, ...add]);
        });
      }
      imported.push({ id: rec.id, label: rec.label, address: rec.address, epoch: p.active.epoch, nextLeaf: st!.next, onchainMaxUsed: p.maxUsed, backupNext: p.backupNext, ...gapInfo });
    }
    if (backup.migrations) {
      const next = { ...(s.data.migrations ?? {}) };
      for (const m of Object.values(backup.migrations)) {
        const fromId = restoredIds.get(m.fromId);
        const toId = restoredIds.get(m.toId);
        if (!fromId || !toId || next[fromId]) continue;
        next[fromId] = { ...m, fromId, toId };
      }
      if (Object.keys(next).length) s.data.migrations = next;
    }
    if (!hasVault) { s.data.keysChangedAt = backup.keysChangedAt; s.data.lastBackupAt = backup.lastBackupAt; }
    const own = await this.installId();
    const peers = [...new Set([...(backup.peers ?? []), ...(s.data.peers ?? [])])].filter((p) => p !== own).slice(0, 16);
    if (peers.length) s.data.peers = peers;
    await this.persistVault();
    if (phrase) await this.keepRecoveryPhrase(phrase);
    for (const a of backup.accounts) if (!plans.some((p) => p.a === a)) for (const k of a.keys) zeroize(k.seed);
    return {
      imported, skipped,
      warning: "Never keep signing from another device that holds the same backup: two signers sharing one LMS key can reuse a one-time leaf."
        + imported.map((x) => " " + x.label + ": " + x.skippedLeaves + " ordinary key slot(s) skipped and never signed with; " + x.blockedProposeLeaves.length + " proposal slot(s) held back because nothing proves they were never signed (used only once no other proposal slot is free); cancel-only slots stay usable so a pending proposal can always be cancelled.").join(""),
    };
  }
}
