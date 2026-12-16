import { AUTO_LOCK_OPTIONS } from "./constants";

export type Request =
  | { type: "getState" }
  | { type: "createVault"; passphrase: string }
  | { type: "unlock"; passphrase: string }
  | { type: "lock" }
  | { type: "activity" }
  | { type: "listAccounts" }
  | { type: "createAccount"; label: string; dailyLimit?: string }
  | { type: "renameAccount"; id: string; label: string }
  | { type: "switchAccount"; id: string }
  | { type: "getAccountView" }
  | { type: "reviewSend"; to: string; amount: string }
  | { type: "send"; reviewId: string }
  | { type: "getActivity" }
  | { type: "exportBackup"; passphrase: string }
  | { type: "confirmBackup" }
  | { type: "importBackup"; blob: string; passphrase: string; merge: boolean }
  | { type: "getRotation" }
  | { type: "executeRotation" }
  | { type: "cancelRotation" }
  | { type: "getSettings" }
  | { type: "updateSettings"; autoLockMinutes?: number; rpcUrl?: string; bundlerUrl?: string; watchAfterRestart?: boolean; rpcFallbackUrls?: string[]; bundlerUrls?: string[] }
  | { type: "getSecurityAlerts" }
  | { type: "checkSecurity" }
  | { type: "dismissSecurityAlert"; accountId: string; kind: AlertKind }
  | { type: "cancelRotationFor"; accountId: string }
  | { type: "getPendingSends" }
  | { type: "releasePendingSends"; confirm: true };

export type RequestType = Request["type"];

export interface StateView {
  hasVault: boolean; locked: boolean; backupDone: boolean; backupStale: boolean; backupAt: number | null; activeAccountId: string | null;
  autoLockMinutes: number; unlockRetryAt: number;
  /** Argon2id progress (0..1) while the passphrase is being stretched, else null. */
  kdfProgress: number | null;
  /** This wallet was restored from a backup: only one device may sign with it at a time. */
  restoredDevice: boolean;
}
export interface AccountSummary { id: string; label: string; address: string; active: boolean }
export interface LeafView { used: number; total: number; warn: boolean; remaining: number; mustRotate: boolean }
export type RotationPhase = "not-proposed" | "proposed" | "ready" | "foreign-pending" | "half-pending" | "foreign-half-pending";
export interface StatusView {
  deployed: boolean; dailyLimitWei: string; remainingTodayWei: string; keyHeld: boolean;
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
  /** lookalike: not a known address, but its first and last characters match one this wallet sent to or owns (address poisoning). */
  warnings: { newRecipient: boolean; contract: boolean; self: boolean; lookalike: boolean };
}
export type SendStatus = "included" | "reverted" | "pending";
export interface SentView {
  txHash: string | null; userOpHash: string; leaf: number; status: SendStatus; deployedAccount: boolean;
  /** pending only: the core's note that the signed op may still land (uncertain submit). */
  warning?: string | null;
}
export interface ActivityItem {
  kind: "send" | "rotation" | "rotation-proposed" | "rotation-cancelled"; txHash: string | null; userOpHash: string | null; to: string | null;
  valueWei: string; leaf: number | null; at: number; status?: SendStatus;
}
export interface BackupView { blob: string; filename: string }
export interface RotationView {
  leaf: LeafView; status: StatusView; pendingKeyPrepared: boolean; backupStale: boolean;
  /** B-08: propose leaf 1015 is used on chain and nothing is pending, so this key can no longer propose a rotation. null: could not check. */
  proposeBlocked?: boolean | null;
}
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
export interface PendingSendsView { items: { userOpHash: string; leaf: number; prefundWei: string; valueWei: string; since: number }[] }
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

export interface ResponseMap {
  getState: StateView; createVault: StateView; unlock: StateView; lock: StateView; activity: null;
  listAccounts: AccountSummary[]; createAccount: AccountSummary; renameAccount: null; switchAccount: null;
  getAccountView: AccountView; reviewSend: ReviewView; send: SentView; getActivity: ActivityItem[];
  exportBackup: BackupView; confirmBackup: StateView; importBackup: StateView;
  getRotation: RotationView; executeRotation: RotationStepView; cancelRotation: RotationStepView;
  getSettings: SettingsView; updateSettings: SettingsView;
  getSecurityAlerts: SecurityAlertsView; checkSecurity: SecurityAlertsView; dismissSecurityAlert: SecurityAlertsView; cancelRotationFor: RotationStepView;
  getPendingSends: PendingSendsView; releasePendingSends: { released: number };
}

export type Response<T = unknown> = { ok: true; data: T } | { ok: false; error: string; code: string };

type Check = (v: unknown) => boolean;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const str = (min: number, max: number, re?: RegExp): Check => (v) => typeof v === "string" && v.length >= min && v.length <= max && (!re || re.test(v));
const passphrase = str(1, 1024);
const label: Check = (v) => typeof v === "string" && v.trim().length >= 1 && v.length <= 32 && !CONTROL.test(v);
const id = str(1, 64, /^[A-Za-z0-9_-]+$/);
const address = str(42, 42, /^0x[0-9a-fA-F]{40}$/);
const amount = str(1, 40, /^[0-9]+(\.[0-9]+)?$/);
const reviewId = str(32, 32, /^[0-9a-f]+$/);
const url = str(8, 200, /^https?:\/\/[^\s]+$/);
const blob = str(2, 1_000_000);
const bool: Check = (v) => typeof v === "boolean";
/** At most this many backup RPCs and extra bundlers each. */
export const MAX_EXTRA_URLS = 3;
const urls: Check = (v) => Array.isArray(v) && v.length <= MAX_EXTRA_URLS && v.every(url);
const minutes: Check = (v) => typeof v === "number" && (AUTO_LOCK_OPTIONS as readonly number[]).includes(v);

type Field = { check: Check; optional?: true };
const SCHEMA: Record<RequestType, Record<string, Field>> = {
  getState: {}, lock: {}, activity: {}, listAccounts: {}, getAccountView: {}, getActivity: {}, confirmBackup: {},
  getRotation: {}, executeRotation: {}, cancelRotation: {}, getSettings: {},
  getSecurityAlerts: {}, checkSecurity: {},
  dismissSecurityAlert: { accountId: { check: id }, kind: { check: (v) => v === "foreign-rotation" || v === "leaf-burn" || v === "key-changed" || v === "watch-degraded" } },
  cancelRotationFor: { accountId: { check: id } },
  getPendingSends: {},
  releasePendingSends: { confirm: { check: (v) => v === true } },
  createVault: { passphrase: { check: passphrase } },
  unlock: { passphrase: { check: passphrase } },
  createAccount: { label: { check: label }, dailyLimit: { check: amount, optional: true } },
  renameAccount: { id: { check: id }, label: { check: label } },
  switchAccount: { id: { check: id } },
  reviewSend: { to: { check: address }, amount: { check: amount } },
  send: { reviewId: { check: reviewId } },
  exportBackup: { passphrase: { check: passphrase } },
  importBackup: { blob: { check: blob }, passphrase: { check: passphrase }, merge: { check: bool } },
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
