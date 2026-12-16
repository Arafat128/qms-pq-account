import { describe, expect, it } from "vitest";
import { acknowledgeBurn, evaluateAccount, evaluateLocked, noteFailure, type AccountWatch, type LocalAccount, type SignedLeaves, type WatchChainState } from "./watch";
import { fromPersisted, toPersisted } from "./watchPersist";

const range = (n: number, from = 0) => Array.from({ length: n }, (_, i) => i + from);
const local = (p: Partial<LocalAccount> = {}): LocalAccount => ({ id: "acc1", label: "Main", address: "0x" + "3".repeat(40), epoch: 0, localNext: 0, pendingKey: null, keyHeld: true, ...p });
const chain = (used: number[], p: Partial<WatchChainState> = {}): WatchChainState => ({ deployed: true, epoch: 0, leavesUsed: used.length, highestUsed: used.length ? Math.max(...used) : -1, pending: null, chainTime: 1000, usedLeaves: used, ...p });
/** Core attribution (R5): foreign slots named with complete evidence. */
const att = (foreign: number[]): SignedLeaves => ({ known: true, leaves: [], epoch: 0, foreign, unverified: [], incomplete: false });
const kinds = (w: AccountWatch) => w.alerts.map((a) => a.kind).sort();
const check = (prev: AccountWatch, used: number[], foreign = used, locked = false) => locked
  ? evaluateLocked(prev, chain(used), { id: "acc1", label: "Main", pendingKey: null }, 9, att(foreign))
  : evaluateAccount({ local: local(), chain: chain(used), prev, now: 9, signed: att(foreign) });

const D30 = range(30);

function dismissed30(locked = false): AccountWatch {
  const raised = check({ baseline: null, alerts: [] }, D30, D30, locked);
  expect(kinds(raised)).toEqual(["leaf-burn"]);
  const d = acknowledgeBurn(raised);
  expect(d.alerts).toEqual([]);
  expect(d.burnAck?.leaves).toEqual(D30);
  return d;
}

describe("burn dismissal compares sets of foreign key slots, not counts", () => {
  it("records the foreign slots that were shown", () => {
    expect(dismissed30().burnAck).toEqual({ epoch: 0, extra: 0, leaves: D30 });
  });

  for (const locked of [false, true]) {
    const where = locked ? "locked" : "unlocked";
    it(where + ": a new foreign slot brings the alert back even when the count is unchanged", () => {
      const d = dismissed30(locked);
      const swapped = [...range(29), 800];
      expect(kinds(check(d, swapped, swapped, locked))).toEqual(["leaf-burn"]);
    });
    it(where + ": slot 800 alone after a dismissed set of 30 different slots shows the alert (old slots gone)", () => {
      const d = dismissed30(locked);
      expect(kinds(check(d, [800], [800], locked))).toEqual(["leaf-burn"]);
    });
    it(where + ": a subset of the dismissed slots keeps the alert dismissed", () => {
      const d = dismissed30(locked);
      expect(check(d, range(10), range(10), locked).alerts).toEqual([]);
      expect(check(d, [], [], locked).alerts).toEqual([]);
    });
    it(where + ": the same set keeps the alert dismissed", () => {
      const d = dismissed30(locked);
      const again = check(d, D30, D30, locked);
      expect(again.alerts).toEqual([]);
      expect(again.burnAck?.leaves).toEqual(D30);
    });
    it(where + ": a new slot on top of the dismissed set shows the alert", () => {
      const d = dismissed30(locked);
      expect(kinds(check(d, [...D30, 800], [...D30, 800], locked))).toEqual(["leaf-burn"]);
    });
  }

  it("an old count-only dismissal (no slot set) hides nothing", () => {
    const d = dismissed30();
    const legacy: AccountWatch = { ...d, burnAck: { epoch: 0, extra: 30 } };
    expect(kinds(check(legacy, D30))).toEqual(["leaf-burn"]);
  });

  it("without attribution, foreign slots are the used slots this wallet never bound", () => {
    const signed: SignedLeaves = { known: true, leaves: [0, 1], epoch: 0 };
    const raised = evaluateAccount({ local: local(), chain: chain([0, 1, 5, 6, 7]), prev: undefined, now: 2, signed });
    const d = acknowledgeBurn(raised);
    expect(d.burnAck?.leaves).toEqual([5, 6, 7]);
    expect(evaluateAccount({ local: local(), chain: chain([0, 1, 6, 7]), prev: d, now: 3, signed }).alerts).toEqual([]);
    expect(kinds(evaluateAccount({ local: local(), chain: chain([0, 1, 6, 8]), prev: d, now: 3, signed }))).toEqual(["leaf-burn"]);
  });

  it("a failed check keeps the named foreign slots, so a dismissal during the outage still records them", () => {
    const raised = check({ baseline: null, alerts: [] }, D30);
    const failed = noteFailure(raised, { id: "acc1", label: "Main" }, 5);
    expect(acknowledgeBurn(failed).burnAck?.leaves).toEqual(D30);
  });

  it("the dismissed slot set survives the on-disk copy, and a malformed set rejects the copy", () => {
    const d = dismissed30();
    const snap = { state: { acc1: d }, accounts: [{ id: "acc1", label: "Main", address: local().address, pendingKey: null }], notified: [], checkedAt: 1, foreignSeen: {} };
    const back = fromPersisted(JSON.parse(JSON.stringify(toPersisted(snap))));
    expect(back?.state.acc1?.burnAck?.leaves).toEqual(D30);
    expect(back?.state.acc1?.foreignLeaves).toEqual(D30);
    const bad = JSON.parse(JSON.stringify(toPersisted(snap)));
    bad.state.acc1.burnAck.leaves = ["800"];
    expect(fromPersisted(bad)).toBeNull();
  });
});
