import { AUTO_LOCK_OPTIONS } from "./constants";
import { normalizeOrigin } from "./dapp";
import type { ActivityKind } from "./txClassify";
import { isAllowedSlippageBps } from "./swap";

export type Request =
  | { type: "getState" }
  | { type: "createVault"; password: string }
  | { type: "unlock"; password: string }
  | { type: "lock" }
  | { type: "activity" }
  | { type: "listAccounts" }
  | { type: "createAccount"; label: string; dailyLimit?: string }
  | { type: "renameAccount"; id: string; label: string }
  | { type: "setDailyLimit"; dailyLimit: string }
  | { type: "cancelDailyLimitIncrease" }
  | { type: "getTokenPolicy"; token: string }
  | { type: "setTokenDailyLimit"; token: string; limit: string }
  | { type: "cancelTokenDailyLimitIncrease"; token: string }
  | { type: "getAllowlistStatus"; target: string }
  | { type: "setAllowlisted"; target: string; allowed: boolean }
  | { type: "listTokenBalances" }
  | { type: "addToken"; address: string }
  | { type: "removeToken"; address: string }
  | { type: "switchAccount"; id: string }
  | { type: "getAccountView" }
  | { type: "reviewSend"; to: string; amount: string }
  | { type: "reviewTokenSend"; token: string; to: string; amount: string }
  | { type: "getSwapQuote"; tokenIn: string; tokenOut: string; amount: string; slippageBps: number }
  | { type: "reviewSwap"; tokenIn: string; tokenOut: string; amount: string; slippageBps: number }
  | { type: "executeSwap"; swapReviewId: string }
  | { type: "send"; reviewId: string }
  | { type: "getActivity" }
  | { type: "exportBackup" }
  | { type: "newRecoveryPhrase" }
  | { type: "revealRecoveryPhrase"; password: string }
  | { type: "confirmBackup" }
  | { type: "importBackup"; blob: string; phrase: string; password?: string; merge: boolean }
  | { type: "getRotation" }
  | { type: "executeRotation"; allowNewLeaf?: true }
  | { type: "cancelRotation"; allowNewLeaf?: true }
  | { type: "recoverLeafState" }
  | { type: "recoverPendingLedger" }
  | { type: "getSettings" }
  | { type: "updateSettings"; autoLockMinutes?: number; rpcUrl?: string; bundlerUrl?: string; watchAfterRestart?: boolean; rpcFallbackUrls?: string[]; bundlerUrls?: string[] }
  | { type: "getSecurityAlerts" }
  | { type: "checkSecurity" }
  | { type: "dismissSecurityAlert"; accountId: string; kind: AlertKind }
  | { type: "cancelRotationFor"; accountId: string }
  | { type: "getPendingSends" }
  | { type: "releasePendingSends"; confirm: true }
  | { type: "getForeignLeafAlert" }
  | { type: "acknowledgeForeignLeaves"; leaves: number[]; confirm: true }
  | { type: "dappGetRequest"; requestId: string }
  | { type: "dappApprove"; requestId: string; acceptMismatch?: true }
  | { type: "dappReject"; requestId: string }
  | { type: "dappReviewTx"; requestId: string }
  | { type: "dappSendTx"; requestId: string; reviewId: string; acceptMismatch?: true }
  | { type: "listConnections" }
  | { type: "disconnectSite"; origin: string }
  | { type: "disconnectAllSites" }
  | { type: "wcPair"; uri: string }
  | { type: "wcDisconnect"; topic: string }
  | { type: "getMigration" }
  | { type: "startMigration"; confirm: true; confirmReuse?: true }
  | { type: "migrateStep"; assetId: string; confirm: true };

export type RequestType = Request["type"];

export interface StateView {
  hasVault: boolean; locked: boolean; backupDone: boolean; backupStale: boolean; backupAt: number | null; activeAccountId: string | null;
  autoLockMinutes: number; unlockRetryAt: number;
  /** Argon2id progress (0..1) while the passphrase is being stretched, else null. */
  kdfProgress: number | null;
  /** This wallet was restored from a backup: only one device may sign with it at a time. */
  restoredDevice: boolean;
  /** After a restore or a recovery from the chain: one-time keys skipped, and proposal / cancel slots held back. null if none. */
  recovery: RecoveryView | null;
  /** The unlocked vault holds a 12-word recovery phrase (false while locked). */
  hasRecoveryPhrase: boolean;
}
export interface RecoveryView { skippedLeaves: number; blockedProposeLeaves: number[]; blockedCancelLeaves: number[] }
export interface AccountSummary { id: string; label: string; address: string; active: boolean }
/** warn: from key 900 (rotate soon); urgent: from key 960 (rotate now). */
/** Rotation urgency from the core's leaf status: soon from key 900 (warn), now from key 960 (urgent). */
export const urgencyOf = (l: { warn: boolean; urgent: boolean }): "none" | "soon" | "now" => (l.urgent ? "now" : l.warn ? "soon" : "none");
export interface LeafView { used: number; total: number; warn: boolean; urgent: boolean; remaining: number; mustRotate: boolean }
export type RotationPhase = "not-proposed" | "proposed" | "ready" | "foreign-pending" | "half-pending" | "foreign-half-pending";
/** PQAccountV2.4 per-token daily cap. supported is false on older accounts (V2.2), which have no token caps. Amounts are raw token units. */
export interface TokenPolicyView {
  supported: boolean; deployed: boolean; version: string | null;
  limit: string | null; remainingToday: string | null;
  pending: { value: string; executeAfter: number } | null;
  chainTime: number | null;
}
export interface AllowlistStatusView { allowed: boolean; pendingAfter: number | null; chainTime: number | null }

export interface TokenBalanceView { accountId?: string; address: string; symbol: string; name: string; decimals: number; balanceRaw: string | null; custom?: boolean; detected?: boolean }
/** Token transfer only: what leaves the account, and the account's balance of it before the send. */
export interface ReviewTokenView { address: string; symbol: string; decimals: number; amountRaw: string; balanceRaw: string | null }
export interface SwapQuoteView {
  tokenIn: { address: string; symbol: string; decimals: number; amountRaw: string; balanceRaw: string | null };
  tokenOut: { address: string; symbol: string; decimals: number; amountOutRaw: string | null; minOutRaw: string | null };
  slippageBps: number;
  path: string[];
  routeSymbols: string[];
  routeKind: "direct" | "via-wqms";
  rate: string;
  needsApproval: boolean;
  allowanceRaw: string | null;
  noLiquidity: boolean;
  problem: string | null;
  /** E-04: how much worse this trade's rate is than a tiny trade on the same route (basis points); null when unknown. */
  priceImpactBps: number | null;
}
export interface SwapReviewView {
  swapReviewId: string;
  fromLabel: string;
  from: string;
  router: string;
  tokenIn: { address: string; symbol: string; decimals: number; amountRaw: string; balanceRaw: string | null };
  tokenOut: { address: string; symbol: string; decimals: number; amountOutRaw: string; minOutRaw: string };
  slippageBps: number;
  path: string[];
  routeSymbols: string[];
  routeKind: "direct" | "via-wqms";
  rate: string;
  needsApproval: boolean;
  steps: 1 | 2;
  feeWei: string;
  gasLimit: string;
  balanceWei: string | null;
  insufficient: boolean;
  fundsProblem: "insufficient" | "unavailable" | null;
  tokenProblem: string | null;
  tokenCapWarning?: string;
  nextLeaf: number;
  expiresAt: number;
  deploysAccount: boolean;
  /** E-04: price impact in basis points (null when unknown). From 1000 the review needs a separate confirmation. */
  priceImpactBps: number | null;
}
export interface SwapSentView {
  txHash: string | null;
  userOpHash: string;
  leaf: number;
  status: SendStatus;
  deployedAccount: boolean;
  warning?: string | null;
  approveTxHash?: string | null;
  approveLeaf?: number | null;
  step1Failed?: boolean;
}
export interface StatusView {
  deployed: boolean; dailyLimitWei: string; remainingTodayWei: string; keyHeld: boolean;
  pendingDailyLimit?: { valueWei: string; executeAfter: number } | null;
  rotation: { phase: RotationPhase; executeAfter: number | null; chainTime: number };
}
export interface AccountView { id: string; label: string; address: string; balanceWei: string | null; leaf: LeafView; status: StatusView | null }
export interface ReviewView {
  reviewId: string; fromLabel: string; from: string; to: string; valueWei: string; feeWei: string; gasLimit: string; maxFeePerGasWei: string;
  totalWei: string; balanceWei: string | null; insufficient: boolean; nextLeaf: number; expiresAt: number; deploysAccount: boolean;
  /** insufficient only: why the core's prefund check (balance, EntryPoint deposit and sends still pending) refused this send. */
  fundsProblem: "insufficient" | "unavailable" | null;
  /** Prefund plus value of this account's earlier sends that may still land, held against its balance (wei). */
  pendingHeldWei: string;
  remainingTodayWei: string | null;
  /** Set for an ERC-20 transfer; absent for a native QMS send. to is the recipient in both cases. */
  token?: ReviewTokenView;
  /** Token transfer only: why the token itself can't be sent (not enough of it, or the account's per-token daily cap). */
  tokenProblem?: string | null;
  /** The cap could not be read; sending is still allowed because the account contract enforces it. */
  tokenCapWarning?: string;
  /** lookalike: not a known address, but its first and last characters match one this wallet sent to or owns (address poisoning). */
  warnings: { newRecipient: boolean; contract: boolean; self: boolean; lookalike: boolean };
  /** E-01: present for any call with data. kind "unknown": the wallet cannot tell what the call does. */
  tokenCall?: TokenCallView;
}
export type TokenCallView =
  | { kind: "unknown"; selector: string; tokenCallShaped: boolean }
  | {
    kind: "approve" | "transfer" | "transferFrom" | "increaseAllowance" | "decreaseAllowance" | "setApprovalForAll";
    selector: string; token: string; symbol: string | null; decimals: number | null; verified: boolean;
    /** Spender, recipient or operator. */
    party: string;
    /** transferFrom: the holder the tokens come from. */
    from?: string;
    fromThisAccount: boolean;
    amountRaw: string | null; unlimited: boolean; approved?: boolean;
    /** The holder's balance of this token, and (allowance calls) the party's current allowance; null when unreadable. */
    balanceRaw: string | null; allowanceRaw: string | null;
  };
export type SendStatus = "included" | "reverted" | "pending";
export interface SentView {
  txHash: string | null; userOpHash: string; leaf: number; status: SendStatus; deployedAccount: boolean;
  /** pending only: the core's note that the signed op may still land (uncertain submit). */
  warning?: string | null;
}
export interface ActivityItem {
  lateId?: string;
  swapOut?: { amountRaw: string; symbol: string; decimals: number };
  kind: ActivityKind; txHash: string | null; userOpHash: string | null; to: string | null;
  valueWei: string; leaf: number | null; at: number; status?: SendStatus;
  /** Why a failed or not-sent row ended that way. Shown under the Activity title. */
  reason?: string;
  method?: string;
  tokenAmount?: string;
  unlimited?: boolean;
  spender?: string;
  classified?: boolean;
  /** receive only: who paid it (the sender, or the WQMS contract for an unwrap). */
  from?: string | null;
  /** receive only: ERC-20 contract, or null for native QMS. */
  token?: string | null;
  logIndex?: number | null;
  /** receive only: arrived inside this account's own operation (swap output, liquidity tokens, unwrap). */
  via?: "swap";
  /** receive only: display symbol and decimals; decimals null when unknown (amount shown in raw units). */
  symbol?: string;
  decimals?: number | null;
}
export interface BackupView { blob: string; filename: string }
export interface RecoveryResultView { skippedLeaves: number; blockedProposeLeaves: number[]; blockedCancelLeaves: number[] }
export interface RotationView {
  leaf: LeafView; status: StatusView; pendingKeyPrepared: boolean; backupStale: boolean;
  /** B-08: all 8 proposal slots (1008-1015) are used on chain and nothing is pending, so this key can no longer propose. null: could not check. */
  proposeBlocked?: boolean | null;
  /** soon: from key 900; now: from key 960. */
  urgency: "none" | "soon" | "now";
  /** Whether this key's records are damaged, so signing waits for "Recover from chain". */
  leafStateDamaged: boolean;
  /** Fee caps for rotation steps (null: could not read them). */
  gasCaps: GasCapsView | null;
}
/**
 * R5 gas: the most a propose, cancel or activate may cost (rotationCapWei), and the highest fee per gas at which a cancel
 * or a proposal still fits it. onChainRotationCap: the account has its own rotation cap (V2.3); false on V2.2, where
 * its normal per-transaction cap applies. currentGasPriceWei: the network's fee now, if it could be read.
 */
export interface GasCapsView { rotationCapWei: string; cancelMaxFeePerGasWei: string; proposeMaxFeePerGasWei: string; onChainRotationCap: boolean; currentGasPriceWei: string | null }
/**
 * pending: submitted but not yet included (never shown as success). message: what happened and what to do, when that is
 * not obvious from the phase. resent: the wallet sent its earlier signed request again unchanged, so no new one-time
 * signature was used.
 */
export interface RotationStepView {
  phase: "proposed" | "propose-pending" | "waiting" | "finalized" | "cancelled" | "half-pending" | "finalize-failed" | "finalize-pending" | "propose-cleared" | "cancelled-but-repending"; txHash: string | null; executeAfter: number | null;
  pending: boolean; message: string | null; resent?: boolean;
}
/** Sends of the active account that may still land and are held against its funds. */
export interface PendingSendsView {
  items: { userOpHash: string; leaf: number; prefundWei: string; valueWei: string; since: number }[];
  /** The last automatic check against the chain (on unlock and every few minutes while unlocked); null: none yet. */
  lastCheck: PendingCheckView | null;
}
/** at: null when the check ran at unlock. incomplete: some sends could not be checked this time. */
/** foreign: a released send's key slot was used by a transaction this wallet didn't sign; unattributed: used, but the logs couldn't say by whom. */
export interface PendingCheckView { at: number | null; cleared: number; held: number; foreign: boolean; unattributed: boolean; incomplete: boolean }
/** R5-1: key uses on chain this wallet can't explain. flagged pauses ordinary sends until acknowledged; rotation stays available. */
export interface ForeignLeafView { flagged: number[]; acknowledged: number[]; unverified: number[]; rpcDisagreement: boolean }
export type AlertKind = "foreign-rotation" | "leaf-burn" | "key-changed" | "watch-degraded" | "leaf-unverified";
export interface SecurityAlertView {
  accountId: string; label: string; kind: AlertKind; since: number;
  /** 0: half-pending (recorded, delay not started). */
  executeAfter: number | null; chainTime: number | null; extraUses: number;
  /** foreign-rotation while locked: matches the prepared key of an on-disk copy that can't be verified until unlock. */
  unconfirmed?: boolean;
}
/** locked: the wallet is locked, so alerts come from the snapshot of the last unlocked check (kept across restarts when watchAfterRestart is on). */
/** verified false: the locked watch runs from an on-disk copy that can't be verified until the next unlock. */
export interface SecurityAlertsView { alerts: SecurityAlertView[]; checkedAt: number | null; locked: boolean; watching: boolean; verified: boolean }
/** watchAfterRestart: the locked security watch keeps a label-free copy in local storage so it survives a browser restart. */
/**
 * rpcFallbackUrls: backup RPCs of chain 19480 the wallet uses to read transaction logs when the main RPC fails.
 * bundlerUrls: extra bundlers a signed transaction is handed to, unchanged, when the main one fails or refuses it.
 */
export interface SettingsView { autoLockMinutes: number; rpcUrl: string; bundlerUrl: string; watchAfterRestart: boolean; rpcFallbackUrls: string[]; bundlerUrls: string[] }

/** A transaction a site asked the wallet to send. dataBytes > 0: it calls a contract (selector: its first 4 bytes). */
export interface DappTxView { from: string | null; to: string; valueWei: string; data: string; dataBytes: number; selector: string | null }
/**
 * A site's request waiting for approval. origin is the browser-verified site origin (never page-supplied).
 * done: already answered (the window can close).
 */
export interface DappRequestView {
  requestId: string; kind: "connect" | "tx" | "wc-proposal"; source: "site" | "walletconnect"; origin: string; createdAt: number; expiresAt: number;
  account: { label: string; address: string } | null; tx: DappTxView | null; done: boolean;
  /** WalletConnect only: the app's own description and Verify's verdict on its domain. */
  walletConnect: WcInfoView | null;
}
/**
 * verify: Reown Verify's verdict on the app's domain. chains / methods: what the app asked for; PQ Wallet grants only
 * eip155:19480 and eth_sendTransaction.
 */
export interface WcInfoView {
  name: string; url: string; icon: string | null; description: string; verify: "verified" | "mismatch" | "unverified" | "scam";
  chains: string[]; methods: string[];
}
/** expiresAt in ms. */
export interface WcSessionView { topic: string; name: string; origin: string | null; icon: string | null; expiresAt: number }
export interface ConnectedSiteView { origin: string; connectedAt: number; expiresAt: number }
export interface ConnectionsView { sites: ConnectedSiteView[]; walletConnect: WcSessionView[] }

export interface ResponseMap {
  getState: StateView; createVault: StateView; unlock: StateView; lock: StateView; activity: null;
  listAccounts: AccountSummary[]; createAccount: AccountSummary; renameAccount: null; switchAccount: null;
  setDailyLimit: SentView; cancelDailyLimitIncrease: SentView;
  getTokenPolicy: TokenPolicyView; setTokenDailyLimit: SentView; cancelTokenDailyLimitIncrease: SentView;
  getAllowlistStatus: AllowlistStatusView; setAllowlisted: SentView;
  listTokenBalances: TokenBalanceView[]; addToken: TokenBalanceView; removeToken: TokenBalanceView[];
  getAccountView: AccountView; reviewSend: ReviewView; reviewTokenSend: ReviewView; getSwapQuote: SwapQuoteView; reviewSwap: SwapReviewView; executeSwap: SwapSentView; send: SentView; getActivity: ActivityItem[];
  exportBackup: BackupView; newRecoveryPhrase: RecoveryPhraseView; revealRecoveryPhrase: RecoveryPhraseView; confirmBackup: StateView; importBackup: StateView;
  getRotation: RotationView; executeRotation: RotationStepView; cancelRotation: RotationStepView; recoverLeafState: RecoveryResultView; recoverPendingLedger: { rebuilt: boolean; held: number; cleared: number };
  getSettings: SettingsView; updateSettings: SettingsView;
  getSecurityAlerts: SecurityAlertsView; checkSecurity: SecurityAlertsView; dismissSecurityAlert: SecurityAlertsView; cancelRotationFor: RotationStepView;
  getPendingSends: PendingSendsView; releasePendingSends: { released: number };
  getForeignLeafAlert: ForeignLeafView; acknowledgeForeignLeaves: { cleared: number };
  dappGetRequest: DappRequestView; dappApprove: null; dappReject: null; dappReviewTx: ReviewView; dappSendTx: SentView;
  listConnections: ConnectionsView; disconnectSite: null; disconnectAllSites: null; wcPair: null; wcDisconnect: null;
  getMigration: MigrationView; startMigration: MigrationView; migrateStep: MigrationView;
}

export interface MigrationAssetView { id: string; kind: "seed" | "deploy" | "token" | "native"; symbol: string; amountWei: string; done: boolean; seedShortfall?: { requiredWei: string; seedWei: string; reserveWei: string } }
export interface MigrationView {
  fromId: string; fromAddress: string; fromVersion: string; toId: string | null; toAddress: string | null;
  factoryReady: boolean; status: string; assets: MigrationAssetView[]; remaining: MigrationAssetView[];
  lastError: string | null; steps: string[];
  reuseCandidate: { id: string; label: string; address: string } | null;
}

export interface RecoveryPhraseView { words: string[] }

export type Response<T = unknown> = { ok: true; data: T } | { ok: false; error: string; code: string; reviewKept?: true };

type Check = (v: unknown) => boolean;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const str = (min: number, max: number, re?: RegExp): Check => (v) => typeof v === "string" && v.length >= min && v.length <= max && (!re || re.test(v));
const passphrase = str(1, 1024);
const phrase = str(1, 1024);
const label: Check = (v) => typeof v === "string" && v.trim().length >= 1 && v.length <= 32 && !CONTROL.test(v);
const id = str(1, 64, /^[A-Za-z0-9_-]+$/);
const address = str(42, 42, /^0x[0-9a-fA-F]{40}$/);
const amount = str(1, 40, /^[0-9]+(\.[0-9]+)?$/);
const tokenAmount = str(1, 74, /^[0-9]+(\.[0-9]+)?$/);
const reviewId = str(32, 32, /^[0-9a-f]+$/);
const url = str(8, 200, /^https?:\/\/[^\s]+$/);
const blob = str(2, 1_000_000);
const requestId = str(32, 32, /^[0-9a-f]+$/);
/** R5-06: the same rule that admits a site when it connects, so every connected site can also be disconnected. */
const origin: Check = (v) => typeof v === "string" && normalizeOrigin(v) === v;
const bool: Check = (v) => typeof v === "boolean";
/** At most this many backup RPCs and extra bundlers each. */
export const MAX_EXTRA_URLS = 3;
const leaves: Check = (v) => Array.isArray(v) && v.length >= 1 && v.length <= 1024 && v.every((q) => Number.isInteger(q) && q >= 0 && q < 1024) && new Set(v).size === v.length;
const urls: Check = (v) => Array.isArray(v) && v.length <= MAX_EXTRA_URLS && v.every(url);
const minutes: Check = (v) => typeof v === "number" && (AUTO_LOCK_OPTIONS as readonly number[]).includes(v);

type Field = { check: Check; optional?: true };
const SCHEMA: Record<RequestType, Record<string, Field>> = {
  getState: {}, lock: {}, activity: {}, listAccounts: {}, getAccountView: {}, getActivity: {}, confirmBackup: {},
  getRotation: {}, executeRotation: { allowNewLeaf: { check: (v) => v === true, optional: true } }, cancelRotation: { allowNewLeaf: { check: (v) => v === true, optional: true } }, recoverLeafState: {}, recoverPendingLedger: {}, getSettings: {},
  getSecurityAlerts: {}, checkSecurity: {},
  dismissSecurityAlert: { accountId: { check: id }, kind: { check: (v) => v === "foreign-rotation" || v === "leaf-burn" || v === "key-changed" || v === "watch-degraded" } },
  cancelRotationFor: { accountId: { check: id } },
  getPendingSends: {},
  releasePendingSends: { confirm: { check: (v) => v === true } },
  getForeignLeafAlert: {},
  acknowledgeForeignLeaves: { leaves: { check: leaves }, confirm: { check: (v) => v === true } },
  dappGetRequest: { requestId: { check: requestId } },
  dappApprove: { requestId: { check: requestId }, acceptMismatch: { check: (v) => v === true, optional: true } },
  dappReject: { requestId: { check: requestId } },
  dappReviewTx: { requestId: { check: requestId } },
  dappSendTx: { requestId: { check: requestId }, reviewId: { check: reviewId }, acceptMismatch: { check: (v) => v === true, optional: true } },
  listConnections: {},
  disconnectSite: { origin: { check: origin } },
  disconnectAllSites: {},
  wcPair: { uri: { check: str(10, 1000, /^\s*wc:/) } },
  wcDisconnect: { topic: { check: str(64, 64, /^[0-9a-f]+$/) } },
  getMigration: {},
  startMigration: { confirm: { check: (v) => v === true }, confirmReuse: { check: (v) => v === true, optional: true } },
  migrateStep: { assetId: { check: str(1, 32, /^[A-Za-z0-9:_-]+$/) }, confirm: { check: (v) => v === true } },
  createVault: { password: { check: passphrase } },
  unlock: { password: { check: passphrase } },
  createAccount: { label: { check: label }, dailyLimit: { check: amount, optional: true } },
  renameAccount: { id: { check: id }, label: { check: label } },
  setDailyLimit: { dailyLimit: { check: amount } },
  cancelDailyLimitIncrease: {},
  getTokenPolicy: { token: { check: address } },
  setTokenDailyLimit: { token: { check: address }, limit: { check: tokenAmount } },
  cancelTokenDailyLimitIncrease: { token: { check: address } },
  getAllowlistStatus: { target: { check: address } },
  setAllowlisted: { target: { check: address }, allowed: { check: bool } },
  listTokenBalances: {},
  addToken: { address: { check: address } },
  removeToken: { address: { check: address } },
  switchAccount: { id: { check: id } },
  reviewSend: { to: { check: address }, amount: { check: amount } },
  reviewTokenSend: { token: { check: address }, to: { check: address }, amount: { check: str(1, 74, /^[0-9]+(\.[0-9]+)?$/) } },
  getSwapQuote: { tokenIn: { check: address }, tokenOut: { check: address }, amount: { check: tokenAmount }, slippageBps: { check: isAllowedSlippageBps } },
  reviewSwap: { tokenIn: { check: address }, tokenOut: { check: address }, amount: { check: tokenAmount }, slippageBps: { check: isAllowedSlippageBps } },
  executeSwap: { swapReviewId: { check: reviewId } },
  send: { reviewId: { check: reviewId } },
  exportBackup: {},
  newRecoveryPhrase: {},
  revealRecoveryPhrase: { password: { check: passphrase } },
  importBackup: { blob: { check: blob }, phrase: { check: phrase }, password: { check: passphrase, optional: true }, merge: { check: bool } },
  updateSettings: { autoLockMinutes: { check: minutes, optional: true }, rpcUrl: { check: url, optional: true }, bundlerUrl: { check: url, optional: true }, watchAfterRestart: { check: bool, optional: true }, rpcFallbackUrls: { check: urls, optional: true }, bundlerUrls: { check: urls, optional: true } },
};

export function parseRequest(input: unknown): Request | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  if (Object.getPrototypeOf(input) !== Object.prototype) return null;
  const o = input as Record<string, unknown>;
  const type = o.type;
  if (typeof type !== "string" || !Object.hasOwn(SCHEMA, type)) return null;
  const spec = SCHEMA[type as RequestType];
  for (const key of Object.keys(o)) if (key !== "type" && !Object.hasOwn(spec, key)) return null;
  for (const [key, field] of Object.entries(spec)) {
    if (!Object.hasOwn(o, key) || o[key] === undefined) {
      if (field.optional) continue;
      return null;
    }
    if (!field.check(o[key])) return null;
  }
  return o as unknown as Request;
}
