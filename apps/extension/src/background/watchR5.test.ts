import { describe, expect, it } from "vitest";
import { evaluateAccount, evaluateLocked, isForeignPending, lockedChainKeyIsOurs, unexplainedLeaves, type WatchChainState } from "./watch";
import { badgeFor, fromPersisted, toPersisted } from "./watchPersist";

const ACC = { id: "acct1", label: "Main", address: "0x" + "11".repeat(20) };
const MINE = { I: "0x" + "aa".repeat(16), root: "0x" + "bb".repeat(32) };
const THIEF = { I: "0x" + "77".repeat(16), root: "0x" + "66".repeat(32) };
const chain = (o: Partial<WatchChainState> = {}): WatchChainState => ({ deployed: true, epoch: 0, leavesUsed: 2, highestUsed: 1, pending: null, chainTime: 1000, usedLeaves: [0, 1], root: MINE.root, keyI: MINE.I, ...o });
const kinds = (w: { alerts: { kind: string }[] }) => w.alerts.map((a) => a.kind).sort();
const known = { known: true, leaves: [0, 1], epoch: 0 };

describe("R5 review MED: the on-disk watch copy is never trusted while locked (PoC W1)", () => {
  const forged = { v: 1, accounts: [{ id: "acct1", address: ACC.address, pendingKey: THIEF }], state: { acct1: { baseline: { epoch: 99, chainUsed: 0, highestUsed: -1, localNext: 0, at: 1 }, alerts: [], burnAck: { epoch: 0, extra: 1000 } } }, notified: ["acct1:foreign-rotation:1"], checkedAt: 1, foreignSeen: {} };

  it("a copy read back from disk is marked untrusted, and the badge shows at least ? for it", () => {
    const snap = fromPersisted(forged)!;
    expect(snap.untrusted).toBe(true);
    expect(badgeFor([], true)).toEqual({ text: "?", color: "#b54708" });
    expect(badgeFor([{ kind: "foreign-rotation" }], true).text).toBe("!");
    expect(badgeFor([], false).text).toBe("");
    // The on-disk format has no trust flag: a copy can never claim to be trusted.
    expect("untrusted" in toPersisted({ ...snap, untrusted: false } as any)).toBe(false);
  });

  it("a forged prepared key does not hide the thief's pending rotation (raised, worded as unconfirmed)", () => {
    const snap = fromPersisted(forged)!;
    const a = snap.accounts[0]!;
    const pending = { ...THIEF, executeAfter: 2000 };
    // The PoC's raw helpers still treat that key as ours; the locked evaluation must not use them on an untrusted copy.
    expect(isForeignPending(pending, { pendingKey: a.pendingKey })).toBe(false);
    const w = evaluateLocked(snap.state.acct1, chain({ pending }), a, 5, known, false, !snap.untrusted);
    expect(kinds(w)).toEqual(["foreign-rotation"]);
    expect(w.alerts[0]!.unconfirmed).toBe(true);
    expect(badgeFor(w.alerts, true).text).toBe("!");
    // A trusted snapshot (written by an unlocked check) still recognises the wallet's own prepared key.
    expect(kinds(evaluateLocked(snap.state.acct1, chain({ pending: { ...MINE, executeAfter: 2000 } }), { ...a, pendingKey: MINE }, 5, known, false, true))).toEqual([]);
  });

  it("a forged key change cannot pass as ours: no leaf record for the chain key means key-changed, whatever the baseline", () => {
    const snap = fromPersisted(forged)!;
    const a = snap.accounts[0]!;
    expect(lockedChainKeyIsOurs({ root: THIEF.root, keyI: THIEF.I }, a.pendingKey, null)).toBe(true);
    const w = evaluateLocked(snap.state.acct1, chain({ epoch: 1, root: THIEF.root, keyI: THIEF.I }), a, 5, { known: false, leaves: [], epoch: null }, false, false);
    expect(kinds(w)).toEqual(["key-changed"]);
    // Our own landed rotation (a leaf record exists for the new root) is still not an alert.
    expect(kinds(evaluateLocked(snap.state.acct1, chain({ epoch: 1 }), a, 5, known, false, false))).toEqual([]);
  });

  it("a forged burn dismissal does not mute key use elsewhere", () => {
    const snap = fromPersisted(forged)!;
    const signed = { ...known, foreign: [5], unverified: [], incomplete: false };
    const w = evaluateLocked(snap.state.acct1, chain({ usedLeaves: [0, 1, 5], leavesUsed: 3 }), snap.accounts[0]!, 5, signed, false, false);
    expect(kinds(w)).toEqual(["leaf-burn"]);
  });
});

describe("R5 core attribution in the watch", () => {
  const local = { ...ACC, epoch: 0, localNext: 2, pendingKey: null, keyHeld: true, keyHeldKnown: true };

  it("only complete-evidence foreign leaves count as burns; unverified ones never do", () => {
    expect(unexplainedLeaves(chain({ leavesUsed: 5 }), { ...known, foreign: [], unverified: [0, 1], incomplete: true })).toBe(0);
    expect(unexplainedLeaves(chain(), { ...known, foreign: [7], unverified: [0], incomplete: true })).toBe(1);
  });

  it("unverified leaves raise the amber leaf-unverified alert (not leaf-burn), and a complete check clears it", () => {
    const w1 = evaluateAccount({ local, chain: chain(), prev: undefined, now: 1, signed: { ...known, foreign: [], unverified: [1], incomplete: true } });
    expect(kinds(w1)).toEqual(["leaf-unverified"]);
    expect(w1.alerts[0]!.extraUses).toBe(1);
    expect(badgeFor(w1.alerts).text).toBe("?");
    const w2 = evaluateAccount({ local, chain: chain(), prev: w1, now: 2, signed: { ...known, foreign: [], unverified: [], incomplete: false } });
    expect(kinds(w2)).toEqual([]);
  });

  it("an incomplete check with no single unverified leaf is still amber; a failed scan keeps the amber alert", () => {
    const w1 = evaluateAccount({ local, chain: chain(), prev: undefined, now: 1, signed: { ...known, foreign: [], unverified: [], incomplete: true } });
    expect(kinds(w1)).toEqual(["leaf-unverified"]);
    expect(w1.alerts[0]!.extraUses).toBe(0);
    expect(kinds(evaluateAccount({ local, chain: chain(), prev: w1, now: 2, scanFailed: true }))).toEqual(["leaf-unverified"]);
  });

  it("foreign and unverified together: red burn plus amber note, badge !", () => {
    const w = evaluateAccount({ local, chain: chain({ usedLeaves: [0, 1, 9], leavesUsed: 3 }), prev: undefined, now: 1, signed: { ...known, foreign: [9], unverified: [1], incomplete: true } });
    expect(kinds(w)).toEqual(["leaf-burn", "leaf-unverified"]);
    expect(badgeFor(w.alerts).text).toBe("!");
  });

  it("the on-disk copy keeps the new alert kind and the unconfirmed flag, and rejects a non-boolean flag", () => {
    const alert = { accountId: "acct1", label: "", kind: "leaf-unverified", since: 1, executeAfter: null, chainTime: 1, extraUses: 2 };
    const base = { v: 1, accounts: [{ id: "acct1", address: ACC.address, pendingKey: null }], notified: [], checkedAt: 1, foreignSeen: {} };
    expect(fromPersisted({ ...base, state: { acct1: { baseline: null, alerts: [alert, { ...alert, kind: "foreign-rotation", executeAfter: 5, unconfirmed: true }] } } })).not.toBeNull();
    expect(fromPersisted({ ...base, state: { acct1: { baseline: null, alerts: [{ ...alert, unconfirmed: "yes" }] } } })).toBeNull();
  });
});
