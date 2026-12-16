// R-01 early warning: detects a pending key rotation this wallet did not propose, and on-chain key usage beyond what
// this device signed (a thief burning leaves so the owner cannot cancel). Pure logic plus a small store; chain reads are
// injected through WatchChain so the ABI-dependent code stays isolated in core/watchChain.ts.

/** executeAfter 0: recorded during validation but the delay has not started (v2_2 half-pending). */
export interface WatchPending { I: string; root: string; executeAfter: number }

/** Everything the watch needs from the chain, normalised. Adapt core/watchChain.ts if the contract ABI changes. */
export interface WatchChainState {
  deployed: boolean;
  epoch: number;
  /** PQAccountV2 leavesUsed: number of UserOps the current key validated on chain. */
  leavesUsed: number;
  /** Highest leaf index of the current epoch consumed on chain (EntryPoint nonces), -1 if none. */
  highestUsed: number;
  pending: WatchPending | null;
  chainTime: number;
}

export interface WatchChain {
  /** null: the account is not deployed. */
  read(address: string, epochHint: number): Promise<WatchChainState | null>;
}

export interface LocalAccount {
  id: string;
  label: string;
  address: string;
  epoch: number;
  /** Local next leaf of the active key (leaves this device signed, burned or skipped). */
  localNext: number;
  /** The rotation key this wallet prepared, if any. */
  pendingKey: { I: string; root: string } | null;
}

export interface Baseline { epoch: number; chainUsed: number; highestUsed: number; localNext: number; at: number }

export type AlertKind = "foreign-rotation" | "leaf-burn" | "key-changed";
export interface SecurityAlert {
  accountId: string;
  label: string;
  kind: AlertKind;
  since: number;
  /** foreign-rotation: when the pending key can activate (chain seconds) and the chain time at detection; 0 = half-pending. */
  executeAfter: number | null;
  chainTime: number | null;
  /** leaf-burn: how many more uses the chain shows than this device accounts for. */
  extraUses: number;
}

export interface AccountWatch { baseline: Baseline | null; alerts: SecurityAlert[] }
export type WatchState = Record<string, AccountWatch>;

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A pending rotation is foreign unless it names exactly the key this wallet prepared. */
export function isForeignPending(pending: WatchPending | null, local: Pick<LocalAccount, "pendingKey">): boolean {
  if (!pending) return false;
  return !(local.pendingKey && eq(local.pendingKey.root, pending.root) && eq(local.pendingKey.I, pending.I));
}

/**
 * Extra on-chain uses since the baseline that this device's own counter does not explain.
 * The local counter also advances for skips (guard window, margins, random restore skips), so local progress can only
 * hide chain progress, never fake it: any chain advance beyond the local advance came from somewhere else.
 */
export function unexplainedUses(base: Baseline, chain: WatchChainState, localNext: number | null): number {
  const byCount = chain.leavesUsed - base.chainUsed;
  const byIndex = chain.highestUsed - base.highestUsed;
  const localAdvance = localNext === null ? 0 : Math.max(0, localNext - base.localNext);
  return Math.max(byCount, byIndex) - localAdvance;
}

export interface EvaluateInput {
  local: LocalAccount;
  chain: WatchChainState | null;
  prev: AccountWatch | undefined;
  now: number;
  /** Re-baseline after this device signed (send, rotation step, cancel): its own progress is then accounted for. */
  rebase?: boolean;
}

export function evaluateAccount({ local, chain, prev, now, rebase }: EvaluateInput): AccountWatch {
  const kept = (prev?.alerts ?? []).filter((a) => a.accountId === local.id);
  if (!chain || !chain.deployed) return { baseline: null, alerts: [] };
  const since = (kind: AlertKind) => kept.find((a) => a.kind === kind)?.since ?? now;
  const alerts: SecurityAlert[] = [];

  if (isForeignPending(chain.pending, local)) {
    alerts.push({ accountId: local.id, label: local.label, kind: "foreign-rotation", since: since("foreign-rotation"), executeAfter: chain.pending!.executeAfter, chainTime: chain.chainTime, extraUses: 0 });
  }

  const base = prev?.baseline ?? null;
  // The account's key changed on chain without this wallet's epoch following: someone else activated a key.
  if (base && chain.epoch > base.epoch && local.epoch < chain.epoch) {
    alerts.push({ accountId: local.id, label: local.label, kind: "key-changed", since: since("key-changed"), executeAfter: null, chainTime: chain.chainTime, extraUses: 0 });
    return { baseline: base, alerts };
  }
  const fresh = !base || base.epoch !== chain.epoch || chain.epoch !== local.epoch;
  let extra = 0;
  if (!fresh && !rebase) extra = unexplainedUses(base, chain, local.localNext);
  const hadBurn = kept.some((a) => a.kind === "leaf-burn");
  // A burn alert stays until the key changes (rotation) or the owner dismisses it.
  if (extra > 0 || (hadBurn && !fresh && !rebase)) {
    const before = kept.find((a) => a.kind === "leaf-burn")?.extraUses ?? 0;
    alerts.push({ accountId: local.id, label: local.label, kind: "leaf-burn", since: since("leaf-burn"), executeAfter: null, chainTime: chain.chainTime, extraUses: Math.max(extra, before) });
  }

  const burned = alerts.some((a) => a.kind === "leaf-burn");
  const baseline: Baseline = fresh || rebase || !burned
    ? { epoch: chain.epoch, chainUsed: chain.leavesUsed, highestUsed: chain.highestUsed, localNext: local.localNext, at: now }
    : base!;
  return { baseline, alerts };
}

/** Locked wallet: the vault (and so the local counter and prepared key) is unreadable; compare the chain with the last snapshot. */
export function evaluateLocked(prev: AccountWatch | undefined, chain: WatchChainState | null, account: { id: string; label: string; pendingKey: LocalAccount["pendingKey"] }, now: number): AccountWatch {
  if (!prev?.baseline) return prev ?? { baseline: null, alerts: [] };
  return evaluateAccount({ local: { ...account, address: "", epoch: prev.baseline.epoch, localNext: prev.baseline.localNext }, chain, prev, now });
}

export const isHalfPending = (a: Pick<SecurityAlert, "kind" | "executeAfter">) => a.kind === "foreign-rotation" && a.executeAfter === 0;

export const alertKey = (a: SecurityAlert) => a.accountId + ":" + a.kind + ":" + (a.kind === "foreign-rotation" ? String(a.executeAfter) : "");

export function timeLeft(executeAfter: number | null, chainTime: number | null, detectedAt: number, now: number): number | null {
  if (executeAfter === null || chainTime === null) return null;
  return Math.max(0, executeAfter - chainTime - Math.floor((now - detectedAt) / 1000));
}

export function formatDuration(secs: number): string {
  if (secs <= 0) return "now";
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60);
  return h > 0 ? h + " h " + m + " min" : m + " min";
}
