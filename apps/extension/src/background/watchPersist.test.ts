import { describe, expect, it } from "vitest";
import { badgeFor, fromPersisted, relabel, toPersisted, watchLabel, type WatchSnapshot } from "./watchPersist";

const ID = "a1b2c3";
const ADDR = "0x1B31Ee344ad5ab1ea086Be9B60Baab292C82daC4";
const snap = (): WatchSnapshot => ({
  state: { [ID]: { baseline: { epoch: 0, chainUsed: 2, highestUsed: 1008, localNext: 1, at: 5 }, alerts: [{ accountId: ID, label: "Savings", kind: "foreign-rotation", since: 9, executeAfter: 100, chainTime: 50, extraUses: 0 }], burnAck: null, failures: 0 } },
  accounts: [{ id: ID, label: "Savings", address: ADDR, pendingKey: { I: "0x" + "ab".repeat(16), root: "0x" + "cd".repeat(32) } }],
  notified: [ID + ":foreign-rotation:100"], checkedAt: 7, foreignSeen: { [ID]: { root: "0x" + "ef".repeat(32), executeAfter: 100, since: 9 } },
});

describe("watch restart copy", () => {
  it("drops every label and keeps the watch data", () => {
    const p = toPersisted(snap());
    const json = JSON.stringify(p);
    expect(json).not.toContain("Savings");
    expect(p.accounts).toEqual([{ id: ID, address: ADDR, pendingKey: snap().accounts[0]!.pendingKey }]);
    expect(p.state[ID]!.baseline).toEqual(snap().state[ID]!.baseline);
    expect(p.notified).toEqual(snap().notified);
    expect(p.foreignSeen).toEqual(snap().foreignSeen);
  });

  it("round-trips, naming accounts by short address", () => {
    const back = fromPersisted(JSON.parse(JSON.stringify(toPersisted(snap()))))!;
    expect(back.accounts[0]!.label).toBe(watchLabel(ADDR));
    expect(watchLabel(ADDR)).toBe("Account 0x1B31…daC4");
    expect(back.state[ID]!.alerts[0]!.label).toBe(watchLabel(ADDR));
    expect(back.state[ID]!.alerts[0]!.kind).toBe("foreign-rotation");
    expect(back.notified).toEqual(snap().notified);
    expect(back.checkedAt).toBe(7);
  });

  it("fails closed on anything malformed", () => {
    const good = () => JSON.parse(JSON.stringify(toPersisted(snap())));
    const cases: ((p: any) => unknown)[] = [
      () => null, () => "x", () => [],
      (p) => ({ ...p, v: 2 }),
      (p) => ({ ...p, accounts: [{ ...p.accounts[0], address: "0x123" }] }),
      (p) => ({ ...p, accounts: [{ ...p.accounts[0], id: "../x" }] }),
      (p) => ({ ...p, accounts: [p.accounts[0], p.accounts[0]] }),
      (p) => ({ ...p, accounts: Array.from({ length: 21 }, (_, i) => ({ ...p.accounts[0], id: "a" + i })) }),
      (p) => ({ ...p, accounts: [{ ...p.accounts[0], pendingKey: { I: "zz", root: "0x00" } }] }),
      (p) => ({ ...p, state: { other: p.state[ID] } }),
      (p) => ({ ...p, state: { [ID]: { ...p.state[ID], alerts: [{ ...p.state[ID].alerts[0], kind: "all-good" }] } } }),
      (p) => ({ ...p, state: { [ID]: { ...p.state[ID], alerts: [{ ...p.state[ID].alerts[0], accountId: "other" }] } } }),
      (p) => ({ ...p, state: { [ID]: { ...p.state[ID], baseline: { epoch: "0" } } } }),
      (p) => ({ ...p, notified: [1] }),
      (p) => ({ ...p, checkedAt: "now" }),
      (p) => ({ ...p, foreignSeen: { other: null } }),
      (p) => ({ ...p, foreignSeen: { [ID]: { root: 5 } } }),
    ];
    for (const f of cases) expect(fromPersisted(f(good()))).toBeNull();
    expect(fromPersisted(good())).not.toBeNull();
  });

  it("relabels alerts with this wallet's labels after unlock", () => {
    const back = fromPersisted(toPersisted(snap()))!;
    expect(relabel(back.state, { [ID]: "Savings" })[ID]!.alerts[0]!.label).toBe("Savings");
    expect(relabel(back.state, {})[ID]!.alerts[0]!.label).toBe(watchLabel(ADDR));
  });
});

describe("toolbar badge", () => {
  it("is red ! for key changes or key use elsewhere, amber ? for a failing watch, empty when clear", () => {
    expect(badgeFor([{ kind: "foreign-rotation" }]).text).toBe("!");
    expect(badgeFor([{ kind: "leaf-burn" }]).text).toBe("!");
    expect(badgeFor([{ kind: "key-changed" }, { kind: "watch-degraded" }]).text).toBe("!");
    expect(badgeFor([{ kind: "watch-degraded" }]).text).toBe("?");
    expect(badgeFor([]).text).toBe("");
  });
});
