import { AUTO_LOCK_OPTIONS } from "./constants";

export type Request =
  | { type: "getState" }
  | { type: "createVault"; passphrase: string }
  | { type: "unlock"; passphrase: string }
  | { type: "lock" }
  | { type: "activity" }
  | { type: "listAccounts" }
  | { type: "createAccount"; label: string }
  | { type: "renameAccount"; id: string; label: string }
  | { type: "switchAccount"; id: string }
  | { type: "getAccountView" }
  | { type: "reviewSend"; to: string; amount: string }
  | { type: "send"; reviewId: string }
  | { type: "getActivity" }
  | { type: "exportBackup"; passphrase: string }
  | { type: "confirmBackup" }
  | { type: "importBackup"; blob: string; passphrase: string; replace: boolean }
  | { type: "planRotation" }
  | { type: "executeRotation" }
  | { type: "getSettings" }
  | { type: "updateSettings"; autoLockMinutes?: number; rpcUrl?: string; bundlerUrl?: string };

export type RequestType = Request["type"];

export interface StateView { hasVault: boolean; locked: boolean; backupDone: boolean; backupStale: boolean; backupAt: number | null; activeAccountId: string | null; autoLockMinutes: number; unlockRetryAt: number }
export interface AccountSummary { id: string; label: string; address: string; active: boolean }
export interface LeafView { used: number; total: number; warn: boolean }
export interface AccountView { id: string; label: string; address: string; balanceWei: string | null; leaf: LeafView }
export interface ReviewView {
  reviewId: string; fromLabel: string; from: string; to: string; valueWei: string; feeWei: string; gasLimit: string; maxFeePerGasWei: string;
  totalWei: string; balanceWei: string | null; insufficient: boolean; nextLeaf: number; expiresAt: number;
  warnings: { newRecipient: boolean; contract: boolean; self: boolean };
}
export interface SentView { txHash: string; userOpHash: string; leaf: number }
export interface ActivityItem { kind: "send" | "rotation"; txHash: string; userOpHash: string | null; to: string | null; valueWei: string; leaf: number | null; at: number }
export interface BackupView { blob: string; filename: string }
export interface RotationPlanView { used: number; total: number; remaining: number; recommended: boolean; summary: string }
export interface SettingsView { autoLockMinutes: number; rpcUrl: string; bundlerUrl: string }

export interface ResponseMap {
  getState: StateView; createVault: StateView; unlock: StateView; lock: StateView; activity: null;
  listAccounts: AccountSummary[]; createAccount: AccountSummary; renameAccount: null; switchAccount: null;
  getAccountView: AccountView; reviewSend: ReviewView; send: SentView; getActivity: ActivityItem[];
  exportBackup: BackupView; confirmBackup: StateView; importBackup: StateView;
  planRotation: RotationPlanView; executeRotation: { txHash: string };
  getSettings: SettingsView; updateSettings: SettingsView;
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
const minutes: Check = (v) => typeof v === "number" && (AUTO_LOCK_OPTIONS as readonly number[]).includes(v);

type Field = { check: Check; optional?: true };
const SCHEMA: Record<RequestType, Record<string, Field>> = {
  getState: {}, lock: {}, activity: {}, listAccounts: {}, getAccountView: {}, getActivity: {}, confirmBackup: {},
  planRotation: {}, executeRotation: {}, getSettings: {},
  createVault: { passphrase: { check: passphrase } },
  unlock: { passphrase: { check: passphrase } },
  createAccount: { label: { check: label } },
  renameAccount: { id: { check: id }, label: { check: label } },
  switchAccount: { id: { check: id } },
  reviewSend: { to: { check: address }, amount: { check: amount } },
  send: { reviewId: { check: reviewId } },
  exportBackup: { passphrase: { check: passphrase } },
  importBackup: { blob: { check: blob }, passphrase: { check: passphrase }, replace: { check: bool } },
  updateSettings: { autoLockMinutes: { check: minutes, optional: true }, rpcUrl: { check: url, optional: true }, bundlerUrl: { check: url, optional: true } },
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
