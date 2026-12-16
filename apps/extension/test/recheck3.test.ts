// Regression tests for RECHECK3 extension findings, through the real background service worker and real core.
import { describe, expect, it } from "vitest";
import { boot, FOREIGN } from "./harness";

const kinds = (v: any) => v.alerts.map((a: any) => a.kind).sort();
const range = (a: number, n: number) => Array.from({ length: n }, (_, i) => a + i);
const T = 60_000;
const foreignNotes = (h: any) => h.notifications.filter((n: any) => n.id.endsWith("foreign-rotation")).length;

describe("B-01 leaf-burn alerts survive this device's own signatures", () => {
  it("burns since the last poll are reported after the owner sends", async () => {
    const h = await boot(); await h.setup();
    h.burn(...range(200, 10));
    expect((await h.send()).ok).toBe(true);
    await h.settle();
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
    expect(h.notifications.some((n) => n.id.endsWith("leaf-burn"))).toBe(true);
  }, T);

  it("an already-raised leaf-burn alert is kept after the owner's next send", async () => {
    const h = await boot(); await h.setup();
    h.burn(...range(200, 10));
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
    // Real R5 core: key slots used by someone else pause ordinary sends until the owner confirms them.
    expect((await h.send()).code).toBe("FOREIGN_SIGNER");
    const flagged = (await h.ok<any>({ type: "getForeignLeafAlert" })).flagged;
    expect(flagged).toEqual(range(200, 10));
    await h.ok({ type: "acknowledgeForeignLeaves", leaves: flagged, confirm: true });
    expect((await h.send()).ok).toBe(true);
    await h.settle();
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
  }, T);

  it("cancelling a foreign rotation keeps the leaf-burn alert", async () => {
    const h = await boot(); await h.setup();
    h.foreignPropose(1008);
    expect(kinds(await h.alerts())).toEqual(["foreign-rotation", "leaf-burn"]);
    const c = await h.ok<any>({ type: "cancelRotationFor", accountId: h.account().id });
    expect(c.phase).toBe("cancelled");
    await h.settle();
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
  }, T);

  it("our own sends, proposal and cancel never raise a leaf-burn alert", async () => {
    const h = await boot(); await h.setup();
    expect((await h.send()).ok).toBe(true);
    expect((await h.send()).ok).toBe(true);
    await h.settle();
    expect(kinds(await h.alerts())).toEqual([]);
    expect((await h.propose()).phase).toBe("proposed");
    await h.settle();
    expect(kinds(await h.alerts())).toEqual([]);
    expect((await h.ok<any>({ type: "cancelRotation" })).phase).toBe("cancelled");
    await h.settle();
    expect(kinds(await h.alerts())).toEqual([]);
  }, T);

  it("a dismissed burn alert stays dismissed until more leaves are burned", async () => {
    const h = await boot(); await h.setup();
    h.burn(...range(200, 3));
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
    await h.ok({ type: "dismissSecurityAlert", accountId: h.account().id, kind: "leaf-burn" });
    expect(kinds(await h.alerts())).toEqual([]);
    h.burn(300);
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
  }, T);
});

describe("B-02 core fast-forward does not explain a thief's leaves", () => {
  it("a thief using the next leaves is reported after ROLLBACK_DETECTED", async () => {
    const h = await boot(); await h.setup();
    h.burn(...range(1, 10));
    const s = await h.send();
    expect(s.code).toBe("ROLLBACK_DETECTED");
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
    await h.send();
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
  }, T);

  it("same with the production resync jitter enabled", async () => {
    const h = await boot({ jitter: true }); await h.setup();
    h.burn(...range(1, 20));
    expect((await h.send()).code).toBe("ROLLBACK_DETECTED");
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
  }, T);

  it("burns while locked are caught and carried into the unlocked state", async () => {
    const h = await boot(); await h.setup();
    await h.ok({ type: "lock" });
    h.burn(...range(200, 5));
    await h.fireAlarm();
    expect(kinds(await h.ok<any>({ type: "getSecurityAlerts" }))).toEqual(["leaf-burn"]);
    await h.ok({ type: "unlock", passphrase: "orbit-Lantern-47-quiet-Harbor-x9" });
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
  }, T);
});

describe("B-03 failed leaf scan", () => {
  it("still raises the foreign-rotation alert and does not report a fresh check", async () => {
    const h = await boot(); await h.setup();
    const t0 = (await h.alerts()).checkedAt;
    h.foreignPropose(1008);
    h.hooks.leafScanError = new Error("batch: the RPC endpoint is rate limiting requests");
    await new Promise((r) => setTimeout(r, 5));
    const v = await h.alerts();
    expect(kinds(v)).toContain("foreign-rotation");
    expect(foreignNotes(h)).toBe(1);
    expect(v.checkedAt).toBe(t0);
  }, T);

  it("still raises the foreign-rotation alert while locked", async () => {
    const h = await boot(); await h.setup();
    await h.ok({ type: "lock" });
    h.foreignPropose(1008);
    h.hooks.leafScanError = new Error("HTTP 429");
    await h.fireAlarm();
    expect(kinds(await h.ok<any>({ type: "getSecurityAlerts" }))).toContain("foreign-rotation");
    expect(foreignNotes(h)).toBe(1);
  }, T);

  it("warns visibly after three consecutive failed account reads, and clears after a good check", async () => {
    const h = await boot(); await h.setup();
    h.hooks.accountReadError = new Error("HTTP 429");
    await h.alerts();
    expect(kinds(await h.alerts())).toEqual([]);
    expect(kinds(await h.alerts())).toEqual(["watch-degraded"]);
    expect(h.notifications.some((n) => n.id.endsWith("watch-degraded"))).toBe(true);
    h.hooks.accountReadError = null;
    expect(kinds(await h.alerts())).toEqual([]);
  }, T);

  it("a failed scan keeps an existing leaf-burn alert", async () => {
    const h = await boot(); await h.setup();
    h.burn(...range(200, 2));
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
    h.hooks.leafScanError = new Error("HTTP 429");
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
  }, T);
});

describe("B-04 key change", () => {
  it("reports a takeover that happened before this device had a baseline", async () => {
    const h = await boot(); await h.setup();
    // Forget the stored watch state, as after a restore or a lost sidecar.
    for (const k of [...h.local.m.keys()]) if (String(k).includes("qms-pq/app/watch")) h.local.m.delete(k);
    await h.session.remove("watchSnapshot");
    await h.local.remove("ext:watchPersist");
    h.acct().epoch = 1n;
    h.acct().root = FOREIGN.root;
    h.acct().I = FOREIGN.I;
    expect(kinds(await h.alerts())).toContain("key-changed");
  }, T);
});

describe("B-05 cancel followed by a re-proposal", () => {
  it("reports the new pending rotation and notifies again", async () => {
    const h = await boot(); await h.setup();
    h.foreignPropose(1008);
    await h.alerts();
    expect(foreignNotes(h)).toBe(1);
    for (const l of h.listeners.button) l("qms-watch:" + h.account().id + ":foreign-rotation", 0);
    const orig = h.net.send.bind(h.net);
    let armed = true;
    (h.net as any).send = async (op: any) => {
      const r = await orig(op);
      if (armed && op.callData.length === 10) { armed = false; h.foreignPropose(1009); }
      return r;
    };
    const c = await h.ok<any>({ type: "cancelRotationFor", accountId: h.account().id });
    expect(c.phase).toBe("cancelled-but-repending");
    expect(c.message).toMatch(/pending again/);
    await h.settle();
    expect(kinds(await h.alerts())).toContain("foreign-rotation");
    expect(foreignNotes(h)).toBe(2);
  }, T);

  it("a plain cancel still reports cancelled", async () => {
    const h = await boot(); await h.setup();
    h.foreignPropose(1008);
    const c = await h.ok<any>({ type: "cancelRotationFor", accountId: h.account().id });
    expect(c.phase).toBe("cancelled");
  }, T);
});

describe("B-06 propose labels", () => {
  it("a propose that was included but cleared is not labelled proposed", async () => {
    const h = await boot(); await h.setup();
    const orig = h.net.send.bind(h.net);
    let armed = true;
    (h.net as any).send = async (op: any) => {
      const r = await orig(op);
      if (armed && op.callData.length === 2 + 2 * 68) { armed = false; h.burn(1016); h.acct().pending = null; }
      return r;
    };
    const r = await h.propose();
    expect(r.phase).toBe("propose-cleared");
    expect(r.message).toMatch(/no rotation is pending/);
  }, T);

  it("a normal propose is still labelled proposed", async () => {
    const h = await boot(); await h.setup();
    const r = await h.propose();
    expect(r.phase).toBe("proposed");
    expect(r.executeAfter).toBeGreaterThan(0);
  }, T);
});

describe("B-08 leaf 1015 used", () => {
  // R5: propose leaves are picked from a fresh scan of 1008..1015, so only all 8 used blocks proposals.
  it("doesn't block proposals when only leaf 1015 is used on chain, and blocks once all 8 slots are used", async () => {
    const h = await boot(); await h.setup();
    expect((await h.ok<any>({ type: "getRotation" })).proposeBlocked).toBe(false);
    h.burn(1015);
    const v = await h.ok<any>({ type: "getRotation" });
    expect(v.status.rotation.phase).toBe("not-proposed");
    expect(v.proposeBlocked).toBe(false);
    h.burn(1008, 1009, 1010, 1011, 1012, 1013, 1014);
    expect((await h.ok<any>({ type: "getRotation" })).proposeBlocked).toBe(true);
  }, T);
});