// R5: the locked security watch survives a browser restart.
//
// chrome.storage.session is cleared when the browser closes, so the locked-watch snapshot alone would leave the watch
// inert until the next unlock. With "keep watching after a restart" on (the default), a copy is also written to
// chrome.storage.local: account ids, addresses, the public values of a prepared rotation key, the watch counters,
// alerts and notification memory. It holds no key material, passphrase, label, amount, recipient or history. Labels are
// stripped before writing; alerts raised from it name the account by its short address until the next unlock.
//
// R5 (review MED): anything that can write local storage can rewrite this copy, and while locked nothing secret is
// available to verify it. So a copy read back from disk is always marked untrusted: it only says which addresses to
// watch. Its prepared key never clears a rotation alert, its burn dismissal is ignored, a key change to a key with no
// local leaf record is key-changed whatever its baseline says, and the badge shows at least "?" until an unlocked
// check (which compares everything with the vault) writes a trusted snapshot again.
import type { AccountWatch, ForeignSeen, LocalAccount, SecurityAlert, WatchState } from "./watch";

export interface WatchSnapshot {
  state: WatchState; accounts: { id: string; label: string; address: string; pendingKey: LocalAccount["pendingKey"] }[]; notified: string[]; checkedAt: number;
  /** B-05: the foreign proposal seen at the last successful check per account (null: none pending then). */
  foreignSeen?: Record<string, ForeignSeen | null>;
  /** Read back from the on-disk copy: unverifiable while locked (see above). Absent on snapshots an unlocked check wrote. */
  untrusted?: boolean;
}

export const PERSIST_VERSION = 1;
export interface PersistedWatch {
  v: typeof PERSIST_VERSION;
  accounts: { id: string; address: string; pendingKey: LocalAccount["pendingKey"] }[];
  state: WatchState; notified: string[]; checkedAt: number; foreignSeen: Record<string, ForeignSeen | null>;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEXV = /^(0x)?[0-9a-fA-F]{1,128}$/;
const KINDS = new Set(["foreign-rotation", "leaf-burn", "key-changed", "watch-degraded", "leaf-unverified"]);
const MAX_ACCOUNTS = 20;

export const watchLabel = (address: string) => "Account " + address.slice(0, 6) + "…" + address.slice(-4);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const numOrNull = (v: unknown) => v === null || num(v);
const leafList = (v: unknown) => Array.isArray(v) && v.length <= 4096 && v.every((q) => Number.isInteger(q) && q >= 0 && q < 65536);

function stripLabels(state: WatchState): WatchState {
  const out: WatchState = {};
  for (const [id, w] of Object.entries(state)) out[id] = { ...w, alerts: w.alerts.map((a) => ({ ...a, label: "" })) };
  return out;
}

/** The on-disk copy of a snapshot: same watch data, no labels. */
export function toPersisted(snap: WatchSnapshot): PersistedWatch {
  return {
    v: PERSIST_VERSION,
    accounts: snap.accounts.map(({ id, address, pendingKey }) => ({ id, address, pendingKey: pendingKey ? { I: pendingKey.I, root: pendingKey.root } : null })),
    state: stripLabels(snap.state), notified: [...snap.notified], checkedAt: snap.checkedAt, foreignSeen: { ...(snap.foreignSeen ?? {}) },
  };
}

function validAlert(a: unknown, id: string): a is SecurityAlert {
  return isObj(a) && a.accountId === id && typeof a.label === "string" && a.label.length <= 64 && typeof a.kind === "string" && KINDS.has(a.kind)
    && num(a.since) && numOrNull(a.executeAfter) && numOrNull(a.chainTime) && num(a.extraUses) && (a.unconfirmed === undefined || typeof a.unconfirmed === "boolean");
}

function validWatch(w: unknown, id: string): w is AccountWatch {
  if (!isObj(w) || !Array.isArray(w.alerts) || !w.alerts.every((a) => validAlert(a, id))) return false;
  const b = w.baseline;
  if (b !== null && b !== undefined && !(isObj(b) && num(b.epoch) && num(b.chainUsed) && num(b.highestUsed) && num(b.localNext) && num(b.at))) return false;
  const k = w.burnAck;
  if (k !== null && k !== undefined && !(isObj(k) && num(k.epoch) && num(k.extra) && (k.leaves === undefined || leafList(k.leaves)))) return false;
  if (w.foreignLeaves !== undefined && !leafList(w.foreignLeaves)) return false;
  if (w.foreignUnnamed !== undefined && !num(w.foreignUnnamed)) return false;
  return w.failures === undefined || num(w.failures);
}

const validKey = (k: unknown) => k === null || (isObj(k) && typeof k.I === "string" && HEXV.test(k.I) && typeof k.root === "string" && HEXV.test(k.root));
const validSeen = (s: unknown) => s === null || (isObj(s) && typeof s.root === "string" && HEXV.test(s.root) && num(s.executeAfter) && num(s.since));

/**
 * Rebuilds a snapshot from the on-disk copy. Fails closed: anything malformed returns null (the watch then waits for
 * the next unlock, as before), so a damaged record can never invent or hide accounts.
 */
export function fromPersisted(raw: unknown): WatchSnapshot | null {
  if (!isObj(raw) || raw.v !== PERSIST_VERSION || !Array.isArray(raw.accounts) || raw.accounts.length > MAX_ACCOUNTS) return null;
  if (!isObj(raw.state) || !Array.isArray(raw.notified) || !raw.notified.every((k) => typeof k === "string" && k.length <= 200) || !num(raw.checkedAt) || !isObj(raw.foreignSeen)) return null;
  const accounts: WatchSnapshot["accounts"] = [];
  const ids = new Set<string>();
  for (const a of raw.accounts) {
    if (!isObj(a) || typeof a.id !== "string" || !ID.test(a.id) || ids.has(a.id) || typeof a.address !== "string" || !ADDRESS.test(a.address) || !validKey(a.pendingKey)) return null;
    ids.add(a.id);
    const pk = a.pendingKey as LocalAccount["pendingKey"];
    accounts.push({ id: a.id, label: watchLabel(a.address), address: a.address, pendingKey: pk ? { I: pk.I, root: pk.root } : null });
  }
  const state: WatchState = {};
  for (const [id, w] of Object.entries(raw.state)) {
    if (!ids.has(id) || !validWatch(w, id)) return null;
    const label = accounts.find((x) => x.id === id)!.label;
    state[id] = { ...w, alerts: w.alerts.map((x) => ({ ...x, label: x.label || label })) };
  }
  const foreignSeen: Record<string, ForeignSeen | null> = {};
  for (const [id, s] of Object.entries(raw.foreignSeen)) {
    if (!ids.has(id) || !validSeen(s)) return null;
    foreignSeen[id] = s as ForeignSeen | null;
  }
  return { state, accounts, notified: raw.notified as string[], checkedAt: raw.checkedAt, foreignSeen, untrusted: true };
}

/** Puts this wallet's own labels back on alerts raised while locked (unlocked only). */
export function relabel(state: WatchState, labels: Record<string, string>): WatchState {
  const out: WatchState = {};
  for (const [id, w] of Object.entries(state)) out[id] = labels[id] ? { ...w, alerts: w.alerts.map((a) => ({ ...a, label: labels[id]! })) } : w;
  return out;
}

const URGENT = new Set(["foreign-rotation", "leaf-burn", "key-changed"]);
/**
 * Toolbar badge: "!" red for a key change or key use elsewhere; "?" amber when key use could not be verified, the watch
 * itself is failing, or the watch runs from an on-disk copy that is unverifiable until the next unlock.
 */
export function badgeFor(alerts: Pick<SecurityAlert, "kind">[], untrusted = false): { text: string; color: string } {
  if (alerts.some((a) => URGENT.has(a.kind))) return { text: "!", color: "#d92d20" };
  if (alerts.length || untrusted) return { text: "?", color: "#b54708" };
  return { text: "", color: "#00000000" };
}
