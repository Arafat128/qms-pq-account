import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, canonicalJson, ctEqual, hexToBytes, randomBytes, utf8 } from "./bytes.ts";
import { CANCEL_ONLY_LEAVES_START, NORMAL_LEAVES, TOTAL_LEAVES } from "./constants.ts";
import { WalletError, fail } from "./errors.ts";
import { withLock } from "./lock.ts";
import { STORAGE_KEYS, type StorageAdapter } from "./storage.ts";

/** Marks a leaf whose two stored copies disagree about the signed message: it can never be signed again. */
export const CONFLICT = "conflict";
/**
 * Marks a propose leaf (1008..1015) that no surviving record proves was never signed, after a restore or a recovery.
 * It is held back: proposals use a provably free propose leaf first and fall back to a held-back one only when none is
 * left, so a restored key can always still propose. A propose leaf can only ever carry proposeKeyRotation or
 * cancelKeyRotation (PQAccountV2.2+), and any proposal is delayed 48 h and cancellable from a cancel-only leaf.
 */
export const UNPROVEN = "unproven";

/** Merge of two bindings of one leaf: equal stays, a held-back mark yields to a real binding, anything else conflicts. */
export function mergeBinding(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined || a === b) return b;
  if (b === undefined) return a;
  if (a === UNPROVEN) return b;
  if (b === UNPROVEN) return a;
  return CONFLICT;
}

export interface LeafState {
  root: string;
  epoch: number;
  /** Every leaf below next is consumed (signed, reserved and abandoned, or skipped). Propose leaves are tracked by signed only. */
  next: number;
  seq: number;
  /** leaf -> userOpHash (hex, no 0x) it is bound to. */
  signed: Record<number, string>;
}

export type LeafLoad =
  | { status: "ok"; state: LeafState }
  | { status: "missing"; state: null; detail: string }
  | { status: "unclear"; state: LeafState | null; detail: string };

interface Rec { kind: "qms-pq-leaf"; v: 1 | 2; root: string; epoch: number; next: number; seq: number; signed: Record<string, string>; writer: string; mac: string }

const isHex64 = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

/**
 * B-08: propose leaves (NORMAL_LEAVES..CANCEL_ONLY_LEAVES_START-1) are claimed by their binding alone and never move
 * the counter, so proposing a rotation early does not end ordinary sends on the current key during the delay.
 */
export const isProposeLeaf = (q: number): boolean => Number.isInteger(q) && q >= NORMAL_LEAVES && q < CANCEL_ONLY_LEAVES_START;
/** Propose or cancel-only leaf (1008-1023): picked by its own scan, so it may be bound above the ordinary counter. */
export const isSpecialLeaf = (q: number): boolean => Number.isInteger(q) && q >= NORMAL_LEAVES && q < TOTAL_LEAVES;

/**
 * Write-ahead one-time-key state. Two MAC-authenticated copies per key (written A then B); a load merges the
 * valid ones (highest counter wins, signed maps are unioned) and reports anything it cannot vouch for as unclear.
 * Not secret (leaf indices are public on chain), but integrity matters: a rolled-back counter is how a leaf gets reused.
 */
export class LeafStore {
  private closed = false;

  private readonly storage: StorageAdapter;
  private readonly macKey: Uint8Array;

  constructor(storage: StorageAdapter, macKey: Uint8Array) {
    if (macKey.length !== 32) throw new Error("leaf MAC key must be 32 bytes");
    this.storage = storage;
    this.macKey = macKey;
  }

  /** After lock(): every further read or write fails instead of using a wiped MAC key. */
  close(): void { this.closed = true; }

  /**
   * R5-1: every read-modify-write of one key's record runs under one exclusive lock (Web Locks across the extension's
   * service worker, popup and pages; in-process otherwise). Without it a fastForward or import in one context could
   * write back a stale copy and drop a binding another context just made, and a dropped binding is how a skipped
   * cancel-only leaf becomes claimable for a second message.
   */
  private locked<T>(root: string, fn: () => Promise<T>): Promise<T> { return withLock("leafrec:" + root, fn); }

  private open(): void { if (this.closed) throw new WalletError("LOCKED", "wallet is locked"); }

  private mac(r: Omit<Rec, "mac">): string {
    return bytesToHex(hmac(sha256, this.macKey, utf8(canonicalJson(r))));
  }

  private parse(raw: string | null | undefined, root: string): Rec | "invalid" | null {
    if (raw === null || raw === undefined) return null;
    let r: Rec;
    try { r = JSON.parse(raw); } catch { return "invalid"; }
    if (!r || r.kind !== "qms-pq-leaf" || (r.v !== 1 && r.v !== 2) || r.root !== root || typeof r.mac !== "string" || !/^[0-9a-f]{64}$/.test(r.mac)) return "invalid";
    const { mac, ...body } = r;
    if (!ctEqual(hexToBytes(mac), hexToBytes(this.mac(body)))) return "invalid";
    if (!Number.isInteger(r.next) || r.next < 0 || r.next > TOTAL_LEAVES) return "invalid";
    if (!Number.isInteger(r.seq) || r.seq < 0 || !Number.isInteger(r.epoch) || r.epoch < 0) return "invalid";
    if (!r.signed || typeof r.signed !== "object") return "invalid";
    for (const [k, v] of Object.entries(r.signed)) {
      const q = Number(k);
      if (!Number.isInteger(q) || q < 0 || q >= TOTAL_LEAVES || (q >= r.next && !isSpecialLeaf(q)) || String(q) !== k || !(isHex64(v) || v === CONFLICT || (v === UNPROVEN && isProposeLeaf(q)))) return "invalid";
    }
    return r;
  }

  async load(root: string): Promise<LeafLoad> {
    this.open();
    const [ra, rb] = await Promise.all([this.storage.get(STORAGE_KEYS.leafA(root)), this.storage.get(STORAGE_KEYS.leafB(root))]);
    const parsed = [this.parse(ra, root), this.parse(rb, root)];
    if (parsed.every((p) => p === null)) return { status: "missing", state: null, detail: "no leaf state stored for this key" };
    const valid = parsed.filter((p): p is Rec => p !== null && p !== "invalid");
    const invalid = parsed.filter((p) => p === "invalid").length;
    if (!valid.length) return { status: "unclear", state: null, detail: "stored leaf state failed authentication" };
    const problems: string[] = [];
    if (invalid) problems.push("one stored copy failed authentication");
    if (new Set(valid.map((v) => v.epoch)).size > 1) problems.push("stored copies disagree on the key epoch");
    const state: LeafState = { root, epoch: Math.max(...valid.map((v) => v.epoch)), next: Math.max(...valid.map((v) => v.next)), seq: Math.max(...valid.map((v) => v.seq)), signed: {} };
    for (const v of valid) for (const [k, msg] of Object.entries(v.signed)) {
      const q = Number(k), prev = state.signed[q];
      if (prev !== undefined && prev !== msg) problems.push("stored copies disagree about leaf " + q);
      state.signed[q] = mergeBinding(prev, msg)!;
    }
    return problems.length ? { status: "unclear", state, detail: problems.join("; ") } : { status: "ok", state };
  }

  private async loadOk(root: string): Promise<LeafState> {
    const l = await this.load(root);
    if (l.status !== "ok") throw new WalletError("LEAF_STATE", "leaf state is " + l.status + " (" + l.detail + "); resync from chain first");
    return l.state;
  }

  /** Persist both copies, then read the primary back to catch a concurrent writer that slipped past the locks. */
  async write(s: LeafState): Promise<void> {
    this.open();
    if (!Number.isInteger(s.next) || s.next < 0 || s.next > TOTAL_LEAVES) fail("LEAF_STATE", "invalid leaf counter");
    const signed: Record<string, string> = {};
    for (const [k, v] of Object.entries(s.signed)) signed[k] = v;
    // v2 (R5): records may bind propose leaves above the counter. Pre-R5 builds cannot open an R5 vault at all (vault
    // payload v2), so they never see these records and cannot rebuild them from scratch.
    const body: Omit<Rec, "mac"> = { kind: "qms-pq-leaf", v: 2, root: s.root, epoch: s.epoch, next: s.next, seq: s.seq, signed, writer: bytesToHex(randomBytes(8)) };
    const raw = JSON.stringify({ ...body, mac: this.mac(body) });
    await this.storage.set(STORAGE_KEYS.leafA(s.root), raw);
    await this.storage.set(STORAGE_KEYS.leafB(s.root), raw);
    const back = await this.storage.get(STORAGE_KEYS.leafA(s.root));
    if (back !== raw) fail("CONCURRENT_WRITE", "leaf state changed underneath this writer; refusing to continue");
  }

  /** First state of a brand-new key. Refuses if anything is stored already. */
  async init(root: string, epoch: number): Promise<void> {
    return this.locked(root, async () => {
      const l = await this.load(root);
      if (l.status !== "missing") fail("LEAF_STATE", "leaf state already exists for this key");
      await this.write({ root, epoch, next: 0, seq: 1, signed: {} });
    });
  }

  /** Write-ahead reservation: the counter is durably past q before q is returned. */
  async reserve(root: string, limit: number): Promise<number> {
    return this.locked(root, async () => {
      const s = await this.loadOk(root);
      const q = s.next;
      if (q >= limit) {
        fail("KEYS_EXHAUSTED",
          limit >= TOTAL_LEAVES ? "all one-time leaves of this key are used" : "only the leaves kept for key rotation remain; rotate the key");
      }
      await this.write({ ...s, next: q + 1, seq: s.seq + 1 });
      return q;
    });
  }

  /**
   * Reserve a specific leaf q >= next (V2.2 propose leaves start at NORMAL_LEAVES). Leaves next..q-1 are skipped
   * and never signed by this device. Durably moves the counter past q before returning q.
   */
  async reserveAt(root: string, q: number, limit: number): Promise<number> {
    return this.locked(root, async () => {
      const s = await this.loadOk(root);
      if (!Number.isInteger(q) || q < s.next) fail("LEAF_REUSE_REFUSED", "leaf " + q + " is below the leaf counter " + s.next);
      if (q >= limit || q >= TOTAL_LEAVES) fail("KEYS_EXHAUSTED", "no usable leaf left for this operation on this key");
      await this.write({ ...s, next: q + 1, seq: s.seq + 1 });
      return q;
    });
  }

  /**
   * D-01: claim cancel-only leaf q (CANCEL_ONLY_LEAVES_START..TOTAL_LEAVES-1) that this store never bound. At or above
   * the counter it is reserved like reserveAt. Below the counter it was skipped (never signed, since every signature
   * needs a binding first), so nothing is written here: bind() makes the claim durable before the signature exists.
   */
  async claimCancelLeaf(root: string, q: number): Promise<number> {
    if (!Number.isInteger(q) || q < CANCEL_ONLY_LEAVES_START || q >= TOTAL_LEAVES) fail("LEAF_REUSE_REFUSED", "leaf " + q + " is not a cancel-only leaf");
    return this.claimUnbound(root, q);
  }

  /**
   * B-08: claim propose leaf q (NORMAL_LEAVES..CANCEL_ONLY_LEAVES_START-1) that this store never bound, like
   * claimCancelLeaf. PQAccountV2.2 accepts only proposeKeyRotation or cancelKeyRotation on these leaves, so even a
   * leaf signed elsewhere under a lost binding can never carry a transfer: the worst case is a proposal or cancel that
   * the owner cancels or repeats. Refusing these leaves instead could leave the key unable to rotate at all.
   * Nothing is written: bind() (under the leaf-record lock) makes the claim durable before the signature exists, and
   * the ordinary counter stays put.
   */
  async claimProposeLeaf(root: string, q: number, allowConflict = false): Promise<number> {
    if (!isProposeLeaf(q)) fail("LEAF_REUSE_REFUSED", "leaf " + q + " is not a propose leaf");
    return this.locked(root, async () => {
      const s = await this.loadOk(root);
      const prev = s.signed[q];
      if (prev !== undefined && !(prev === UNPROVEN || (prev === CONFLICT && allowConflict))) fail("LEAF_REUSE_REFUSED", "leaf " + q + " is already bound to a message; refusing to reuse a one-time key");
      return q;
    });
  }

  private claimUnbound(root: string, q: number): Promise<number> {
    return this.locked(root, async () => {
      const s = await this.loadOk(root);
      if (s.signed[q] !== undefined) fail("LEAF_REUSE_REFUSED", "leaf " + q + " is already bound to a message; refusing to reuse a one-time key");
      if (q >= s.next) await this.write({ ...s, next: q + 1, seq: s.seq + 1 });
      return q;
    });
  }

  /** Durably bind a freshly reserved leaf to the exact message it will sign, before the signature exists. */
  async bind(root: string, q: number, msgHex: string, opts: { reclaimConflict?: boolean } = {}): Promise<void> {
    if (!isHex64(msgHex)) fail("INVALID_INPUT", "message must be a 32-byte hex digest");
    return this.locked(root, async () => {
      const s = await this.loadOk(root);
      if (!Number.isInteger(q) || q < 0 || (q >= s.next && !isSpecialLeaf(q))) fail("LEAF_REUSE_REFUSED", "leaf " + q + " was not reserved");
      const prev = s.signed[q];
      if (prev === msgHex) return;
      // A held-back propose leaf (or, as the last resort pickProposeLeaf allows, a conflicted one) is claimed by binding it.
      const reclaim = isProposeLeaf(q) && (prev === UNPROVEN || (prev === CONFLICT && opts.reclaimConflict === true));
      if (prev !== undefined && !reclaim) fail("LEAF_REUSE_REFUSED", "leaf " + q + " is already bound to a different message; refusing to reuse a one-time key");
      await this.write({ ...s, signed: { ...s.signed, [q]: msgHex }, seq: s.seq + 1 });
    });
  }

  /** Re-read persisted state and require that q is bound to exactly this message. Called right before signing. */
  async assertBound(root: string, q: number, msgHex: string): Promise<void> {
    const s = await this.loadOk(root);
    if (!(q < s.next || isSpecialLeaf(q)) || s.signed[q] !== msgHex) fail("LEAF_REUSE_REFUSED", "leaf " + q + " is not durably bound to this message");
  }

  /**
   * Move the counter forward only (never backward). Used for chain resync, restores and imports. mergeSigned adds
   * bindings from another copy (a backup); a leaf bound to two different messages becomes CONFLICT (never signable).
   */
  async fastForward(root: string, epoch: number, minNext: number, mergeSigned?: Record<string, string>): Promise<LeafState> {
    return this.locked(root, async () => {
      const l = await this.load(root);
      const cur = l.state;
      const signed: Record<number, string> = { ...(cur?.signed ?? {}) };
      let floor = 0;
      for (const [k, v] of Object.entries(mergeSigned ?? {})) {
        const q = Number(k);
        if (!Number.isInteger(q) || q < 0 || q >= TOTAL_LEAVES || !(isHex64(v) || v === CONFLICT || (v === UNPROVEN && isProposeLeaf(q)))) fail("LEAF_STATE", "invalid leaf binding in merged state");
        signed[q] = mergeBinding(signed[q], v)!;
        // Propose leaves may stay bound above the counter (B-08); every other bound leaf must sit below it, or the
        // record would not parse back.
        if (!isSpecialLeaf(q)) floor = Math.max(floor, q + 1);
      }
      const next = Math.min(TOTAL_LEAVES, Math.max(cur?.next ?? 0, Math.ceil(minNext), floor));
      const s: LeafState = { root, epoch: Math.max(epoch, cur?.epoch ?? 0), next, seq: (cur?.seq ?? 0) + 1, signed };
      await this.write(s);
      return s;
    });
  }

}
