import { describe, expect, it } from "vitest";
import { toWatchState } from "../core/watchChain";
import {
  acknowledgeBurn, evaluateAccount, isHalfPending, evaluateLocked, formatDuration, isForeignPending, isNewForeignEvent, noteFailure, timeLeft, unexplainedLeaves,
  type AccountWatch, type LocalAccount, type SignedLeaves, type WatchChainState,
} from "./watch";
import { signedFromRecords } from "./signedLeaves";

const KEY_A = { I: "0x" + "a".repeat(32), root: "0x" + "1".repeat(64) };
const KEY_B = { I: "0x" + "b".repeat(32), root: "0x" + "2".repeat(64) };
const range = (n: number, from = 0) => Array.from({ length: n }, (_, i) => i + from);
const local = (p: Partial<LocalAccount> = {}): LocalAccount => ({ id: "acc1", label: "Main", address: "0x" + "3".repeat(40), epoch: 0, localNext: 5, pendingKey: null, keyHeld: true, ...p });
const chain = (p: Partial<WatchChainState> = {}): WatchChainState => ({ deployed: true, epoch: 0, leavesUsed: 5, highestUsed: 4, pending: null, chainTime: 1000, usedLeaves: range(5), ...p });
const signed = (leaves: number[], known = true): SignedLeaves => ({ known, leaves, epoch: 0 });
const OWN5 = signed(range(5));
const base = (l = local(), c = chain(), s: SignedLeaves | null = OWN5): AccountWatch => evaluateAccount({ local: l, chain: c, prev: undefined, now: 1, signed: s });
const kinds = (w: AccountWatch) => w.alerts.map((a) => a.kind);

describe("R-01 foreign rotation", () => {
  it("flags a pending key this wallet did not prepare", () => {
    const w = evaluateAccount({ local: local(), chain: chain({ pending: { ...KEY_B, executeAfter: 1000 + 172800 } }), prev: base(), now: 2, signed: OWN5 });
    expect(kinds(w)).toEqual(["foreign-rotation"]);
    expect(w.alerts[0]!.executeAfter).toBe(173800);
  });
  it("does not flag the wallet's own proposal", () => {
    const w = evaluateAccount({ local: local({ pendingKey: KEY_A }), chain: chain({ pending: { ...KEY_A, executeAfter: 5000 } }), prev: base(), now: 2, signed: OWN5 });
    expect(w.alerts).toEqual([]);
  });
  it("flags a pending key whose root matches but I differs", () => {
    expect(isForeignPending({ ...KEY_A, I: KEY_B.I, executeAfter: 1 }, { pendingKey: KEY_A })).toBe(true);
  });
  it("clears once the foreign proposal is gone", () => {
    const flagged = evaluateAccount({ local: local(), chain: chain({ pending: { ...KEY_B, executeAfter: 9 } }), prev: base(), now: 2, signed: OWN5 });
    expect(evaluateAccount({ local: local(), chain: chain(), prev: flagged, now: 3, signed: OWN5 }).alerts).toEqual([]);
  });
});

describe("R-01 leaf burn by signed set (B-01, B-02)", () => {
  it("flags chain usage that advanced while this device signed nothing", () => {
    const w = evaluateAccount({ local: local(), chain: chain({ leavesUsed: 40, highestUsed: 39, usedLeaves: range(40) }), prev: base(), now: 2, signed: OWN5 });
    expect(kinds(w)).toEqual(["leaf-burn"]);
    expect(w.alerts[0]!.extraUses).toBe(35);
  });
  it("does not flag this device's own sends", () => {
    const w = evaluateAccount({ local: local({ localNext: 8 }), chain: chain({ leavesUsed: 8, highestUsed: 7, usedLeaves: range(8) }), prev: base(), now: 2, signed: signed(range(8)) });
    expect(w.alerts).toEqual([]);
  });
  it("does not flag local skips (guard window, margins) without chain progress", () => {
    const w = evaluateAccount({ local: local({ localNext: 30 }), chain: chain(), prev: base(), now: 2, signed: OWN5 });
    expect(w.alerts).toEqual([]);
  });
  it("flags burns of skipped leaves below the local counter", () => {
    const b = base(local({ localNext: 50 }), chain({ leavesUsed: 20, highestUsed: 19, usedLeaves: range(20) }), signed(range(20)));
    const w = evaluateAccount({ local: local({ localNext: 50 }), chain: chain({ leavesUsed: 25, highestUsed: 24, usedLeaves: range(25) }), prev: b, now: 2, signed: signed(range(20)) });
    expect(kinds(w)).toEqual(["leaf-burn"]);
  });
  it("B-01: this device signing afterwards does not absorb a burn or wipe the alert", () => {
    const burned = evaluateAccount({ local: local(), chain: chain({ leavesUsed: 7, highestUsed: 6, usedLeaves: [...range(5), 5, 6] }), prev: base(), now: 2, signed: OWN5 });
    expect(kinds(burned)).toEqual(["leaf-burn"]);
    // owner then signs leaf 7 (now in the signed set) and the local counter jumps
    const after = evaluateAccount({ local: local({ localNext: 8 }), chain: chain({ leavesUsed: 8, highestUsed: 7, usedLeaves: range(8) }), prev: burned, now: 3, signed: signed([...range(5), 7]) });
    expect(kinds(after)).toEqual(["leaf-burn"]);
    expect(after.alerts[0]!.extraUses).toBe(2);
  });
  it("B-01: a burn not yet seen is still reported when this device signed in between", () => {
    const w = evaluateAccount({ local: local({ localNext: 6 }), chain: chain({ leavesUsed: 7, highestUsed: 1010, usedLeaves: [...range(5), 5, 1010] }), prev: base(), now: 2, signed: signed(range(6)) });
    expect(kinds(w)).toEqual(["leaf-burn"]);
    expect(w.alerts[0]!.extraUses).toBe(1);
  });
  it("B-02: a counter fast-forward past thief leaves does not explain them", () => {
    const w = evaluateAccount({ local: local({ localNext: 40 }), chain: chain({ leavesUsed: 8, highestUsed: 7, usedLeaves: range(8) }), prev: base(), now: 2, signed: OWN5 });
    expect(kinds(w)).toEqual(["leaf-burn"]);
    expect(w.alerts[0]!.extraUses).toBe(3);
  });
  it("keeps the alert until the key rotates or the owner dismisses it; dismissal holds until more burns appear", () => {
    const burned = evaluateAccount({ local: local(), chain: chain({ leavesUsed: 40, highestUsed: 39, usedLeaves: range(40) }), prev: base(), now: 2, signed: OWN5 });
    const again = evaluateAccount({ local: local(), chain: chain({ leavesUsed: 41, highestUsed: 40, usedLeaves: range(41) }), prev: burned, now: 3, signed: OWN5 });
    expect(again.alerts[0]!.extraUses).toBe(36);
    const dismissed = acknowledgeBurn(again);
    expect(dismissed.alerts).toEqual([]);
    expect(evaluateAccount({ local: local(), chain: chain({ leavesUsed: 41, highestUsed: 40, usedLeaves: range(41) }), prev: dismissed, now: 4, signed: OWN5 }).alerts).toEqual([]);
    expect(kinds(evaluateAccount({ local: local(), chain: chain({ leavesUsed: 42, highestUsed: 41, usedLeaves: range(42) }), prev: dismissed, now: 5, signed: OWN5 }))).toEqual(["leaf-burn"]);
    expect(evaluateAccount({ local: local({ epoch: 1 }), chain: chain({ epoch: 1, leavesUsed: 0, highestUsed: -1, usedLeaves: [] }), prev: again, now: 6, signed: signed([]) }).alerts).toEqual([]);
  });
  it("fails closed when the signed set is unreadable", () => {
    expect(unexplainedLeaves(chain(), signed([], false))).toBe(5);
    expect(unexplainedLeaves(chain({ leavesUsed: 0, usedLeaves: [] }), signed([], false))).toBe(0);
    expect(unexplainedLeaves(chain({ usedLeaves: undefined }), OWN5)).toBeNull();
  });
  it("a failed leaf scan keeps an existing burn alert", () => {
    const burned = evaluateAccount({ local: local(), chain: chain({ leavesUsed: 40, highestUsed: 39, usedLeaves: range(40) }), prev: base(), now: 2, signed: OWN5 });
    const w = evaluateAccount({ local: local(), chain: chain({ usedLeaves: undefined }), prev: burned, now: 3, signed: null, scanFailed: true });
    expect(kinds(w)).toEqual(["leaf-burn"]);
  });
  it("undeployed accounts have nothing to watch", () => {
    expect(evaluateAccount({ local: local(), chain: null, prev: base(), now: 2 })).toEqual({ baseline: null, alerts: [], failures: 0 });
  });
});

describe("B-04 key change without a baseline", () => {
  it("reports a takeover seen on the very first check", () => {
    // R4-11: an epoch advance is a takeover when the chain key is not one this wallet holds.
    const w = evaluateAccount({ local: local({ keyHeld: false }), chain: chain({ epoch: 1 }), prev: undefined, now: 1, signed: OWN5 });
    expect(kinds(w)).toEqual(["key-changed"]);
  });
  it("R4-11: an epoch advance to a key this wallet holds (its landed finalize) is not a takeover", () => {
    const w = evaluateAccount({ local: local({ keyHeld: true }), chain: chain({ epoch: 1, leavesUsed: 1, usedLeaves: [0] }), prev: base(), now: 2, signed: signed([0]) });
    expect(kinds(w)).toEqual([]);
    expect(w.baseline?.epoch).toBe(1);
  });
  it("reports a chain key this wallet does not hold even at the same epoch", () => {
    const w = evaluateAccount({ local: local({ keyHeld: false }), chain: chain(), prev: base(), now: 2, signed: OWN5 });
    expect(kinds(w)).toEqual(["key-changed"]);
  });
  it("does not report this wallet's own completed rotation", () => {
    const w = evaluateAccount({ local: local({ epoch: 1 }), chain: chain({ epoch: 1, leavesUsed: 0, usedLeaves: [] }), prev: base(), now: 2, signed: signed([]) });
    expect(w.alerts).toEqual([]);
  });
});

describe("R-01 locked wallet", () => {
  it("compares the chain with the last unlocked snapshot", () => {
    const snap = base();
    expect(kinds(evaluateLocked(snap, chain({ pending: { ...KEY_B, executeAfter: 77 } }), { id: "acc1", label: "Main", pendingKey: null }, 3, OWN5))).toEqual(["foreign-rotation"]);
    expect(kinds(evaluateLocked(snap, chain({ leavesUsed: 9, highestUsed: 8, usedLeaves: range(9) }), { id: "acc1", label: "Main", pendingKey: null }, 3, OWN5))).toEqual(["leaf-burn"]);
    expect(evaluateLocked(snap, chain(), { id: "acc1", label: "Main", pendingKey: null }, 3, OWN5).alerts).toEqual([]);
  });
  it("flags a foreign proposal even without a baseline", () => {
    expect(kinds(evaluateLocked(undefined, chain({ pending: { ...KEY_B, executeAfter: 77 } }), { id: "x", label: "x", pendingKey: null }, 1, OWN5))).toEqual(["foreign-rotation"]);
  });
});

describe("B-03 degraded watch", () => {
  it("warns after three consecutive failed checks and keeps earlier alerts", () => {
    const burned = evaluateAccount({ local: local(), chain: chain({ leavesUsed: 6, usedLeaves: range(6) }), prev: base(), now: 2, signed: OWN5 });
    let w = noteFailure(burned, local(), 3);
    expect(kinds(w)).toEqual(["leaf-burn"]);
    w = noteFailure(w, local(), 4);
    expect(kinds(w)).toEqual(["leaf-burn"]);
    w = noteFailure(w, local(), 5);
    expect(kinds(w)).toEqual(["leaf-burn", "watch-degraded"]);
    expect(w.alerts[1]!.extraUses).toBe(3);
    const ok = evaluateAccount({ local: local(), chain: chain({ leavesUsed: 6, usedLeaves: range(6) }), prev: w, now: 6, signed: OWN5 });
    expect(kinds(ok)).toEqual(["leaf-burn"]);
    expect(ok.failures).toBe(0);
  });
});

describe("B-05 re-proposal detection", () => {
  const p = { ...KEY_B, executeAfter: 500 };
  it("treats a foreign proposal after a check with none pending as new", () => {
    expect(isNewForeignEvent(null, p, true)).toBe(true);
    expect(isNewForeignEvent({ root: KEY_B.root, executeAfter: 500, since: 1 }, p, true)).toBe(false);
    expect(isNewForeignEvent({ root: KEY_A.root, executeAfter: 500, since: 1 }, p, true)).toBe(true);
    expect(isNewForeignEvent(null, p, false)).toBe(false);
  });
});

describe("signed leaf records", () => {
  const root = "ab".repeat(32);
  const rec = (signedMap: Record<string, string>, r = root) => JSON.stringify({ kind: "qms-pq-leaf", v: 1, root: r, epoch: 0, next: 3, seq: 1, signed: signedMap, writer: "x", mac: "y" });
  it("unions both copies and ignores other keys' records", () => {
    const s = signedFromRecords("0x" + root, [rec({ 0: "a", 2: "b" }), rec({ 2: "b", 1008: "c" }), rec({ 5: "d" }, "cd".repeat(32))]);
    expect(s).toEqual({ known: true, leaves: [0, 2, 1008], epoch: 0, hashes: { 0: "a", 2: "b", 1008: "c" } });
  });
  it("is unknown when no record is readable", () => {
    expect(signedFromRecords(root, [undefined, "not json"]).known).toBe(false);
  });
});

describe("time left", () => {
  it("counts down from the chain time at detection", () => {
    expect(timeLeft(1000 + 7200, 1000, 0, 600_000)).toBe(6600);
    expect(timeLeft(10, 1000, 0, 0)).toBe(0);
    expect(formatDuration(6600)).toBe("1 h 50 min");
  });
});

describe("v2_2 pending decoding", () => {
  const st = (pending: { I: string; root: string; executeAfter: number } | null) => ({ deployed: true, epoch: 1n, root: KEY_A.root, I: KEY_A.I, leavesUsed: 3, pending, gasCostCapWei: null }) as never;
  it("keeps a core pending rotation with executeAfter 0 as half-pending", () => {
    const s = toWatchState(st({ I: "0x" + "B".repeat(32), root: "0x" + "C".repeat(64), executeAfter: 0 }), [true, true, false, true], 50);
    expect(s).toEqual({ deployed: true, epoch: 1, leavesUsed: 3, highestUsed: 3, pending: { I: "0x" + "b".repeat(32), root: "0x" + "c".repeat(64), executeAfter: 0 }, chainTime: 50, usedLeaves: [0, 1, 3], root: KEY_A.root, keyI: KEY_A.I.toLowerCase() });
    expect(isHalfPending({ kind: "foreign-rotation", executeAfter: 0 })).toBe(true);
  });
  it("maps no pending rotation and an undeployed account", () => {
    expect(toWatchState(st(null), [], 1)!.pending).toBeNull();
    expect(toWatchState({ deployed: false, epoch: 0n, root: null, I: null, leavesUsed: 0, pending: null, gasCostCapWei: null } as never, [], 1)).toBeNull();
  });
  it("flags a foreign half-pending proposal", () => {
    const r = evaluateAccount({ local: local(), chain: chain({ pending: { ...KEY_B, executeAfter: 0 } }), prev: base(), now: 2, signed: OWN5 });
    expect(kinds(r)).toEqual(["foreign-rotation"]);
    expect(r.alerts[0]!.executeAfter).toBe(0);
  });
});