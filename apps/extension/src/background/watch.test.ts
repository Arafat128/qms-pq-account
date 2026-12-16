import { describe, expect, it } from "vitest";
import { toWatchState } from "../core/watchChain";
import { evaluateAccount, isHalfPending, evaluateLocked, formatDuration, isForeignPending, timeLeft, unexplainedUses, type AccountWatch, type LocalAccount, type WatchChainState } from "./watch";

const KEY_A = { I: "0x" + "a".repeat(32), root: "0x" + "1".repeat(64) };
const KEY_B = { I: "0x" + "b".repeat(32), root: "0x" + "2".repeat(64) };
const local = (p: Partial<LocalAccount> = {}): LocalAccount => ({ id: "acc1", label: "Main", address: "0x" + "3".repeat(40), epoch: 0, localNext: 5, pendingKey: null, ...p });
const chain = (p: Partial<WatchChainState> = {}): WatchChainState => ({ deployed: true, epoch: 0, leavesUsed: 5, highestUsed: 4, pending: null, chainTime: 1000, ...p });
const base = (l = local(), c = chain()): AccountWatch => evaluateAccount({ local: l, chain: c, prev: undefined, now: 1 });

describe("R-01 foreign rotation", () => {
  it("flags a pending key this wallet did not prepare", () => {
    const w = evaluateAccount({ local: local(), chain: chain({ pending: { ...KEY_B, executeAfter: 1000 + 172800 } }), prev: base(), now: 2 });
    expect(w.alerts.map((a) => a.kind)).toEqual(["foreign-rotation"]);
    expect(w.alerts[0]!.executeAfter).toBe(173800);
  });
  it("does not flag the wallet's own proposal", () => {
    const w = evaluateAccount({ local: local({ pendingKey: KEY_A }), chain: chain({ pending: { ...KEY_A, executeAfter: 5000 } }), prev: base(), now: 2 });
    expect(w.alerts).toEqual([]);
  });
  it("flags a pending key whose root matches but I differs", () => {
    expect(isForeignPending({ ...KEY_A, I: KEY_B.I, executeAfter: 1 }, { pendingKey: KEY_A })).toBe(true);
  });
  it("clears once the foreign proposal is gone", () => {
    const flagged = evaluateAccount({ local: local(), chain: chain({ pending: { ...KEY_B, executeAfter: 9 } }), prev: base(), now: 2 });
    expect(evaluateAccount({ local: local(), chain: chain(), prev: flagged, now: 3 }).alerts).toEqual([]);
  });
});

describe("R-01 leaf burn", () => {
  it("flags chain usage that advanced while this device signed nothing", () => {
    const w = evaluateAccount({ local: local(), chain: chain({ leavesUsed: 40, highestUsed: 39 }), prev: base(), now: 2 });
    expect(w.alerts.map((a) => a.kind)).toEqual(["leaf-burn"]);
    expect(w.alerts[0]!.extraUses).toBe(35);
  });
  it("does not flag this device's own sends", () => {
    const w = evaluateAccount({ local: local({ localNext: 8 }), chain: chain({ leavesUsed: 8, highestUsed: 7 }), prev: base(), now: 2 });
    expect(w.alerts).toEqual([]);
  });
  it("does not flag local skips (guard window, margins) without chain progress", () => {
    const w = evaluateAccount({ local: local({ localNext: 30 }), chain: chain(), prev: base(), now: 2 });
    expect(w.alerts).toEqual([]);
  });
  it("flags burns of skipped leaves below the local counter", () => {
    const b = base(local({ localNext: 50 }), chain({ leavesUsed: 20, highestUsed: 19 }));
    const w = evaluateAccount({ local: local({ localNext: 50 }), chain: chain({ leavesUsed: 25, highestUsed: 24 }), prev: b, now: 2 });
    expect(w.alerts.map((a) => a.kind)).toEqual(["leaf-burn"]);
  });
  it("keeps the alert and its baseline until the key rotates or the device re-baselines", () => {
    const burned = evaluateAccount({ local: local(), chain: chain({ leavesUsed: 40, highestUsed: 39 }), prev: base(), now: 2 });
    const again = evaluateAccount({ local: local(), chain: chain({ leavesUsed: 41, highestUsed: 40 }), prev: burned, now: 3 });
    expect(again.alerts[0]!.extraUses).toBe(36);
    expect(again.baseline).toEqual(burned.baseline);
    expect(evaluateAccount({ local: local({ localNext: 41 }), chain: chain({ leavesUsed: 41, highestUsed: 40 }), prev: again, now: 4, rebase: true }).alerts).toEqual([]);
    expect(evaluateAccount({ local: local({ epoch: 1 }), chain: chain({ epoch: 1, leavesUsed: 0, highestUsed: -1 }), prev: again, now: 5 }).alerts).toEqual([]);
  });
  it("flags a key change on chain that this wallet did not make", () => {
    const w = evaluateAccount({ local: local(), chain: chain({ epoch: 1, leavesUsed: 1, highestUsed: 0 }), prev: base(), now: 2 });
    expect(w.alerts.map((a) => a.kind)).toEqual(["key-changed"]);
  });
  it("undeployed accounts have nothing to watch", () => {
    expect(evaluateAccount({ local: local(), chain: null, prev: base(), now: 2 })).toEqual({ baseline: null, alerts: [] });
  });
});

describe("R-01 locked wallet", () => {
  it("compares the chain with the last unlocked snapshot", () => {
    const snap = base();
    expect(evaluateLocked(snap, chain({ pending: { ...KEY_B, executeAfter: 77 } }), { id: "acc1", label: "Main", pendingKey: null }, 3).alerts.map((a) => a.kind)).toEqual(["foreign-rotation"]);
    expect(evaluateLocked(snap, chain({ leavesUsed: 9, highestUsed: 8 }), { id: "acc1", label: "Main", pendingKey: null }, 3).alerts.map((a) => a.kind)).toEqual(["leaf-burn"]);
    expect(evaluateLocked(snap, chain(), { id: "acc1", label: "Main", pendingKey: null }, 3).alerts).toEqual([]);
  });
  it("does nothing without a snapshot", () => {
    expect(evaluateLocked(undefined, chain({ leavesUsed: 99 }), { id: "x", label: "x", pendingKey: null }, 1).alerts).toEqual([]);
  });
  it("unexplainedUses ignores local progress", () => {
    expect(unexplainedUses({ epoch: 0, chainUsed: 5, highestUsed: 4, localNext: 5, at: 0 }, chain({ leavesUsed: 7, highestUsed: 6 }), 7)).toBe(0);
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
    expect(s).toEqual({ deployed: true, epoch: 1, leavesUsed: 3, highestUsed: 3, pending: { I: "0x" + "b".repeat(32), root: "0x" + "c".repeat(64), executeAfter: 0 }, chainTime: 50 });
    expect(isHalfPending({ kind: "foreign-rotation", executeAfter: 0 })).toBe(true);
  });
  it("maps no pending rotation and an undeployed account", () => {
    expect(toWatchState(st(null), [], 1)!.pending).toBeNull();
    expect(toWatchState({ deployed: false, epoch: 0n, root: null, I: null, leavesUsed: 0, pending: null, gasCostCapWei: null } as never, [], 1)).toBeNull();
  });
  it("flags a foreign half-pending proposal", () => {
    const r = evaluateAccount({ local: local(), chain: chain({ pending: { ...KEY_B, executeAfter: 0 } }), prev: base(), now: 2 });
    expect(r.alerts.map((a) => a.kind)).toEqual(["foreign-rotation"]);
    expect(r.alerts[0]!.executeAfter).toBe(0);
  });
});
