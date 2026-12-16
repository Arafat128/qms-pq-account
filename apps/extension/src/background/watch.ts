// R-01 early warning: detects a pending key rotation this wallet did not propose, and on-chain key usage beyond what
// this device signed (a thief burning leaves so the owner cannot cancel). Pure logic plus a small store; chain reads are
// injected through WatchChain so the ABI-dependent code stays isolated in core/watchChain.ts.
//
// Leaf-burn accounting is by signed set (B-01/B-02): a leaf used on chain is explained only if this wallet's own leaf
// store bound it (core leaf record "signed" map, see background/signedLeaves.ts). The local counter is never trusted,
// because the core moves it past leaves someone else used (resync, ROLLBACK fast-forward). There is no rebase: this
// device's own signatures are in the signed set before they can land, so they never look like burns.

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
  /** Leaf indices of the current epoch consumed on chain. Absent when the leaf scan failed or was not done. */
  usedLeaves?: number[];
  /** lmsRoot of the key the chain currently trusts (lower case), if read. */
  root?: string | null;
  /** lmsI of the key the chain currently trusts (lower case), if read. */
  keyI?: string | null;
}

export interface WatchAccountState {
  deployed: boolean;
  epoch: number;
  leavesUsed: number;
  pending: WatchPending | null;
  chainTime: number;
  root: string | null;
  /** lmsI of the key the chain currently trusts (lower case), if read. */
  keyI?: string | null;
}

export interface WatchChain {
  /** Account state and pending rotation only (cheap). null: the account is not deployed. */
  readAccount(address: string): Promise<WatchAccountState | null>;
  /** Full leaf scan of one epoch: used leaf indices. */
  readLeaves(address: string, epoch: number): Promise<number[]>;
  /** Both, for callers that need the combined view. */
  read(address: string, epochHint: number): Promise<WatchChainState | null>;
}

/**
 * Leaves this wallet bound (signed) for the key that is active on chain, from the core's leaf records.
 * known=false: the record could not be read reliably; nothing is explained then (fail closed).
 */
export interface SignedLeaves {
  known: boolean; leaves: number[]; epoch: number | null;
  /** Unlocked path (core getLeafUsage) and locked path (R4-03 hash attribution): used leaves this wallet cannot vouch for. */
  foreign?: number[];
  /** R4-03 locked path: leaf -> userOpHash (hex, no 0x) this wallet bound to it. */
  hashes?: Record<number, string>;
  /**
   * R5 core attribution (attributeLeaves / getLeafUsage). When present, foreign holds only complete-evidence foreign
   * leaves, unverified the used leaves whose user could not be verified, and incomplete is true when any read was
   * incomplete or inconsistent. Only foreign raises leaf-burn.
   */
  unverified?: number[];
  incomplete?: boolean;
}

/**
 * A deployed account whose chain key identifier is all zeros is not a real chain state: a v2_2 account always stores
 * the I of its key. Test chains that only report the root produce it. Never true for a key someone else activated.
 */
export function chainKeyIdMissing(chain: Pick<WatchChainState, "keyI"> | null | undefined): boolean {
  return !!chain?.keyI && /^0x0{32,64}$/.test(chain.keyI);
}

export interface LocalAccount {
  id: string;
  label: string;
  address: string;
  epoch: number;
  /** Local next leaf of the active key (leaves this device signed, burned or skipped). Informational only. */
  localNext: number;
  /** The rotation key this wallet prepared, if any. */
  pendingKey: { I: string; root: string } | null;
  /** Unlocked only: the chain's active key is one this wallet holds (core AccountStatus.keyHeld). */
  keyHeld?: boolean;
  /** False while the account is undeployed: the chain then reports zero root/I, so keyHeld=false means nothing (B-04).
   *  Also false when the chain reports a zero key identifier and this device holds a leaf record for the chain root. */
  keyHeldKnown?: boolean;
}

export interface Baseline { epoch: number; chainUsed: number; highestUsed: number; localNext: number; at: number }

/**
 * leaf-burn: complete evidence that someone else used this key (red). leaf-unverified: used key slots whose user could
 * not be verified (logs unreadable or incomplete); not proof of a problem, never shown as one, never shown as safe (amber).
 */
export type AlertKind = "foreign-rotation" | "leaf-burn" | "key-changed" | "watch-degraded" | "leaf-unverified";
export interface SecurityAlert {
  accountId: string;
  label: string;
  kind: AlertKind;
  since: number;
  /** foreign-rotation: when the pending key can activate (chain seconds) and the chain time at detection; 0 = half-pending. */
  executeAfter: number | null;
  chainTime: number | null;
  /** leaf-burn: how many more uses the chain shows than this device accounts for. watch-degraded: consecutive failed checks.
   *  leaf-unverified: used key slots whose user could not be verified (0: only the overall check was incomplete). */
  extraUses: number;
  /** foreign-rotation, locked only: the pending key matches the prepared key in an on-disk copy that cannot be verified
   *  while locked. Still raised (never trusted to clear an alert); the wording asks the owner to unlock and confirm. */
  unconfirmed?: boolean;
}

export interface AccountWatch {
  baseline: Baseline | null;
  alerts: SecurityAlert[];
  /** leaf-burn alert dismissed by the owner, with the foreign key slots at that time; it returns if any foreign slot
   *  appears that is not in that set (or the foreign count exceeds the slots that can be named). leaves absent: an old
   *  count-only dismissal, which hides nothing (fail safe). */
  burnAck?: { epoch: number; extra: number; leaves?: number[] } | null;
  /** Foreign key slots named by the last complete check, recorded when the owner dismisses the burn alert. */
  foreignLeaves?: number[];
  /** Foreign uses the last complete check could count but not name by slot (leavesUsed above the attributed uses). */
  foreignUnnamed?: number;
  /** Consecutive watch runs whose chain reads failed for this account. */
  failures?: number;
}

/** A foreign proposal seen at some check: used to tell a re-proposal apart from the one already notified (B-05). */
export interface ForeignSeen { root: string; executeAfter: number; since: number }
export type WatchState = Record<string, AccountWatch>;

/** Consecutive failed checks before the owner is warned that the security watch cannot reach the chain. */
export const DEGRADED_AFTER = 3;

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A pending rotation is foreign unless it names exactly the key this wallet prepared. */
export function isForeignPending(pending: WatchPending | null, local: Pick<LocalAccount, "pendingKey">): boolean {
  if (!pending) return false;
  return !(local.pendingKey && eq(local.pendingKey.root, pending.root) && eq(local.pendingKey.I, pending.I));
}

/**
 * Leaves used on chain that this wallet never bound. null when it cannot be decided (scan missing or signed set
 * unreadable): callers then keep the previous alert instead of clearing it.
 */
export function unexplainedLeaves(chain: WatchChainState, signed: SignedLeaves | null): number | null {
  if (!chain.usedLeaves) return null;
  // R5: with core attribution, only complete-evidence foreign leaves count; missing or unreadable evidence is unverified.
  if (signed?.unverified !== undefined) return (signed.foreign ?? []).length;
  if (!signed || !signed.known) return chain.usedLeaves.length > 0 || chain.leavesUsed > 0 ? Math.max(chain.usedLeaves.length, chain.leavesUsed) : 0;
  // The core's own foreign list (getLeafUsage) is used when present; otherwise the same set difference is computed here.
  const own = new Set(signed.leaves);
  const foreign = signed.foreign ? signed.foreign.length : chain.usedLeaves.filter((q) => !own.has(q)).length;
  // Count check: leavesUsed above the used leaves this wallet signed means uses the scan did not attribute to us.
  const ownUsed = chain.usedLeaves.length - foreign;
  return Math.max(foreign, chain.leavesUsed - ownUsed);
}

/**
 * The foreign key slots a complete check can name, plus how many foreign uses it could only count. null when the check
 * cannot decide (scan missing). Dismissal compares these sets, never counts alone.
 */
export function foreignLeafSet(chain: WatchChainState, signed: SignedLeaves | null): { leaves: number[]; unnamed: number } | null {
  if (!chain.usedLeaves) return null;
  const uniq = (xs: number[]) => [...new Set(xs)].sort((p, q) => p - q);
  if (signed?.unverified !== undefined) return { leaves: uniq(signed.foreign ?? []), unnamed: 0 };
  if (!signed || !signed.known) {
    if (!(chain.usedLeaves.length > 0 || chain.leavesUsed > 0)) return { leaves: [], unnamed: 0 };
    return { leaves: uniq(chain.usedLeaves), unnamed: Math.max(0, chain.leavesUsed - chain.usedLeaves.length) };
  }
  const own = new Set(signed.leaves);
  const leaves = uniq(signed.foreign ?? chain.usedLeaves.filter((q) => !own.has(q)));
  const ownUsed = chain.usedLeaves.length - leaves.length;
  return { leaves, unnamed: Math.max(0, chain.leavesUsed - ownUsed - leaves.length) };
}

export interface EvaluateInput {
  local: LocalAccount;
  chain: WatchChainState | null;
  prev: AccountWatch | undefined;
  now: number;
  /** This wallet's bound leaves for the chain's active key. */
  signed?: SignedLeaves | null;
  /** Leaf scan failed: keep leaf-burn state as it was. */
  scanFailed?: boolean;
  /** Unlocked: core getLeafUsage reported KEY_MISMATCH (chain key is not one this wallet holds). */
  keyMismatch?: boolean;
  /** Locked: compare epochs instead of asking the core whether the chain key is held. */
  locked?: boolean;
  /**
   * R4-11, locked only: the chain's active key is one this wallet created (its prepared rotation key from the locked
   * snapshot, or a key this device holds a leaf record for). An epoch advance to it is our own rotation landing.
   */
  ownKey?: boolean;
  /** Locked from an on-disk copy that cannot be verified while locked: a key change to a key without a local leaf record is
   *  key-changed whatever the copy's baseline says. */
  untrusted?: boolean;
  /** Locked from an unverified copy: the prepared key it claims (only used to word a foreign-rotation alert). */
  claimedKey?: LocalAccount["pendingKey"];
}

export function evaluateAccount({ local, chain, prev, now, signed = null, scanFailed = false, locked = false, keyMismatch = false, ownKey = false, untrusted = false, claimedKey = null }: EvaluateInput): AccountWatch {
  // A completed rotation to a key this wallet holds retires the old key: its burn alert and dismissal no longer apply.
  const rotated = !!chain?.deployed && !!prev?.baseline && chain.epoch > prev.baseline.epoch && (locked || local.keyHeld !== false);
  const kept = (prev?.alerts ?? []).filter((a) => a.accountId === local.id && !(rotated && a.kind === "leaf-burn"));
  if (rotated && prev) prev = { ...prev, burnAck: null };
  const failures = prev?.failures ?? 0;
  if (!chain || !chain.deployed) return { baseline: null, alerts: [], failures: 0 };
  const since = (kind: AlertKind) => kept.find((a) => a.kind === kind)?.since ?? now;
  const alerts: SecurityAlert[] = [];
  const keepKind = (kind: AlertKind) => { const a = kept.find((x) => x.kind === kind); if (a) alerts.push(a); };

  if (isForeignPending(chain.pending, local)) {
    const unconfirmed = !!claimedKey && !isForeignPending(chain.pending, { pendingKey: claimedKey });
    alerts.push({ accountId: local.id, label: local.label, kind: "foreign-rotation", since: since("foreign-rotation"), executeAfter: chain.pending!.executeAfter, chainTime: chain.chainTime, extraUses: 0, ...(unconfirmed ? { unconfirmed } : {}) });
  }

  const base = prev?.baseline ?? null;
  // The chain trusts a key this wallet does not hold: someone else activated a key. Independent of any baseline (B-04).
  // R4-11: an epoch advance to a key this wallet holds is its own rotation landing (a finalize-pending that landed
  // later), not a takeover. The core adopts it before the unlocked check (syncRotation).
  // R4-12: while locked, a key-changed alert raised earlier (possibly without a baseline) stays until the chain key is
  // shown to be ours again; it is never relabelled as leaf-burn.
  const keptKeyChanged = kept.some((a) => a.kind === "key-changed");
  const takenOver = locked
    ? ownKey ? false : keptKeyChanged || (untrusted && chain.epoch > 0) || (!!base && chain.epoch > Math.min(base.epoch, local.epoch))
    : keyMismatch || (local.keyHeld === false && local.keyHeldKnown !== false) || (chain.epoch > local.epoch && local.keyHeld !== true);
  if (takenOver) {
    alerts.push({ accountId: local.id, label: local.label, kind: "key-changed", since: since("key-changed"), executeAfter: null, chainTime: chain.chainTime, extraUses: 0 });
    keepKind("watch-degraded");
    return { baseline: base, alerts, burnAck: prev?.burnAck ?? null, failures, ...(prev?.foreignLeaves ? { foreignLeaves: prev.foreignLeaves, foreignUnnamed: prev.foreignUnnamed ?? 0 } : {}) };
  }

  const hadBurn = kept.some((a) => a.kind === "leaf-burn");
  const extra = scanFailed ? null : unexplainedLeaves(chain, signed);
  const ack = prev?.burnAck && prev.burnAck.epoch === chain.epoch ? prev.burnAck : null;
  const fset = scanFailed ? null : foreignLeafSet(chain, signed);
  // Dismissal is by set: any foreign slot outside the dismissed set brings the alert back, even if the count did not grow
  // (an old slot can leave the window or be reconciled as ours while a new foreign one appears).
  const acked = ack && Array.isArray(ack.leaves) ? new Set(ack.leaves) : null;
  const newBurn = extra !== null && extra > 0 && (fset
    ? !acked || fset.leaves.some((q) => !acked.has(q)) || fset.unnamed > (ack?.extra ?? 0)
    : extra > (ack?.extra ?? 0));
  const foreignLeaves = fset ? fset.leaves : prev?.foreignLeaves;
  const foreignUnnamed = fset ? fset.unnamed : prev?.foreignUnnamed;
  // A burn alert stays until the key changes (rotation) or the owner dismisses it.
  if (newBurn || hadBurn) {
    const before = kept.find((a) => a.kind === "leaf-burn")?.extraUses ?? 0;
    alerts.push({ accountId: local.id, label: local.label, kind: "leaf-burn", since: since("leaf-burn"), executeAfter: null, chainTime: chain.chainTime, extraUses: Math.max(extra ?? 0, before) });
  }
  // R5: used key slots whose user could not be verified: amber, cleared by the next complete check.
  const unverified = scanFailed || signed?.unverified === undefined ? null : signed.unverified.length;
  if (unverified !== null && (unverified > 0 || signed?.incomplete)) {
    alerts.push({ accountId: local.id, label: local.label, kind: "leaf-unverified", since: since("leaf-unverified"), executeAfter: null, chainTime: chain.chainTime, extraUses: unverified });
  } else if (scanFailed) keepKind("leaf-unverified");
  // A successful check clears the "watch degraded" warning.
  if (scanFailed) keepKind("watch-degraded");

  const baseline: Baseline = { epoch: chain.epoch, chainUsed: chain.leavesUsed, highestUsed: chain.highestUsed, localNext: local.localNext, at: now };
  return { baseline, alerts, burnAck: ack, failures: scanFailed ? failures : 0, ...(foreignLeaves ? { foreignLeaves, foreignUnnamed: foreignUnnamed ?? 0 } : {}) };
}

/**
 * Locked wallet: the vault is unreadable, so the prepared key and keyHeld come from the last unlocked snapshot, and the
 * signed set from the core's leaf records (readable while locked; they hold no secrets).
 */
export function evaluateLocked(prev: AccountWatch | undefined, chain: WatchChainState | null, account: { id: string; label: string; pendingKey: LocalAccount["pendingKey"] }, now: number, signed: SignedLeaves | null, scanFailed = false, trusted = true): AccountWatch {
  if (!prev?.baseline && !chain) return prev ?? { baseline: null, alerts: [] };
  // R5 (review MED): an on-disk copy cannot be verified while locked, so its prepared key never makes a pending rotation
  // or the chain key "ours", and its burn dismissal never hides key use elsewhere. Unlocking re-checks against the vault.
  const pendingKey = trusted ? account.pendingKey : null;
  if (!trusted && prev) prev = { ...prev, burnAck: null };
  const epoch = prev?.baseline?.epoch ?? chain!.epoch;
  const ownKey = lockedChainKeyIsOurs(chain, pendingKey, signed);
  return evaluateAccount({
    local: { ...account, pendingKey, address: "", epoch, localNext: prev?.baseline?.localNext ?? 0 }, chain, prev, now, signed, scanFailed, locked: true, ownKey,
    untrusted: !trusted, claimedKey: trusted ? null : account.pendingKey,
  });
}

/**
 * R4-11, locked: the vault is unreadable, so "ours" is decided from public data only. The chain key is ours when it is
 * the rotation key this wallet prepared (recorded in the locked snapshot while unlocked), or when this device holds a
 * leaf record for the chain root (records are only created for keys this wallet generated). A key someone else
 * activated has neither.
 */
export function lockedChainKeyIsOurs(chain: Pick<WatchChainState, "root" | "keyI"> | null, pendingKey: LocalAccount["pendingKey"], signed: SignedLeaves | null): boolean {
  if (!chain?.root) return false;
  if (pendingKey && eq(pendingKey.root, chain.root) && (!chain.keyI || chainKeyIdMissing(chain) || eq(pendingKey.I, chain.keyI))) return true;
  return !!signed?.known;
}

/** Records a failed check; after DEGRADED_AFTER consecutive failures the account gets a visible warning. */
export function noteFailure(prev: AccountWatch | undefined, account: { id: string; label: string }, now: number): AccountWatch {
  const failures = (prev?.failures ?? 0) + 1;
  const alerts = [...(prev?.alerts ?? [])];
  if (failures >= DEGRADED_AFTER && !alerts.some((a) => a.kind === "watch-degraded")) {
    alerts.push({ accountId: account.id, label: account.label, kind: "watch-degraded", since: now, executeAfter: null, chainTime: null, extraUses: failures });
  } else {
    const i = alerts.findIndex((a) => a.kind === "watch-degraded");
    if (i >= 0) alerts[i] = { ...alerts[i]!, extraUses: failures };
  }
  return { baseline: prev?.baseline ?? null, alerts, burnAck: prev?.burnAck ?? null, failures, ...(prev?.foreignLeaves ? { foreignLeaves: prev.foreignLeaves, foreignUnnamed: prev.foreignUnnamed ?? 0 } : {}) };
}

/** Owner dismissed the leaf-burn alert: remember which foreign slots were shown so the same burns do not re-raise it. */
export function acknowledgeBurn(w: AccountWatch): AccountWatch {
  const burn = w.alerts.find((a) => a.kind === "leaf-burn");
  const epoch = w.baseline?.epoch ?? 0;
  if (!burn) return w;
  const leaves = [...new Set(w.foreignLeaves ?? [])].sort((p, q) => p - q);
  const prevAck = w.burnAck && w.burnAck.epoch === epoch && Array.isArray(w.burnAck.leaves) ? w.burnAck : null;
  const unnamed = Math.max(w.foreignUnnamed ?? 0, prevAck?.extra ?? 0);
  return { ...w, alerts: w.alerts.filter((a) => a.kind !== "leaf-burn"), burnAck: { epoch, extra: unnamed, leaves } };
}

export const isHalfPending = (a: Pick<SecurityAlert, "kind" | "executeAfter">) => a.kind === "foreign-rotation" && a.executeAfter === 0;

export const alertKey = (a: SecurityAlert) => a.accountId + ":" + a.kind + ":" + (a.kind === "foreign-rotation" ? String(a.executeAfter) : "");

/**
 * B-05: a foreign proposal that appeared after the previous check saw none (for example re-proposed right after the
 * owner's cancel, possibly in the same block with the same executeAfter) is a new event and must notify again.
 */
export function isNewForeignEvent(prevSeen: ForeignSeen | null | undefined, pending: WatchPending | null, foreign: boolean): boolean {
  if (!pending || !foreign) return false;
  if (!prevSeen) return true;
  return !eq(prevSeen.root, pending.root);
}

export function timeLeft(executeAfter: number | null, chainTime: number | null, detectedAt: number, now: number): number | null {
  if (executeAfter === null || chainTime === null) return null;
  return Math.max(0, executeAfter - chainTime - Math.floor((now - detectedAt) / 1000));
}

export function formatDuration(secs: number): string {
  if (secs <= 0) return "now";
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60);
  return h > 0 ? h + " h " + m + " min" : m + " min";
}
