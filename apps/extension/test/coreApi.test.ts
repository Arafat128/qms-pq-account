// Integration of the recheck3 core API into the extension watch, through the real background and real core.
import { describe, expect, it, vi } from "vitest";
import { boot, FOREIGN, PASS } from "./harness";

const kinds = (v: any) => v.alerts.map((a: any) => a.kind).sort();
const range = (a: number, n: number) => Array.from({ length: n }, (_, i) => a + i);
const T = 90_000;
const ZERO_I = ("0x" + "0".repeat(32)) as any;
const FOREIGN2 = { I: ("0x" + "33".repeat(16)) as any, root: ("0x" + "44".repeat(32)) as any };

describe("core getLeafUsage in the unlocked watch", () => {
  it("reports leaves a thief used, and agrees with the locked storage reader", async () => {
    const h = await boot(); await h.setup();
    const spy = vi.spyOn(h.core(), "getLeafUsage");
    h.burn(...range(300, 4));
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
    expect(spy).toHaveBeenCalled();
    await h.ok({ type: "lock" });
    await h.fireAlarm();
    expect(kinds(await h.ok<any>({ type: "getSecurityAlerts" }))).toEqual(["leaf-burn"]);
    await h.ok({ type: "unlock", passphrase: PASS });
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
  }, T);

  it("maps KEY_MISMATCH (chain trusts a key this wallet does not hold) to the key-changed alert", async () => {
    const h = await boot(); await h.setup();
    h.acct().epoch = 1n; h.acct().root = FOREIGN.root; h.acct().I = FOREIGN.I;
    await expect(h.core().getLeafUsage(h.account().id)).rejects.toMatchObject({ code: "KEY_MISMATCH" });
    expect(kinds(await h.alerts())).toContain("key-changed");
  }, T);

  it("keeps the foreign-rotation alert when the core leaf usage read fails (B-03)", async () => {
    const h = await boot(); await h.setup();
    h.foreignPropose(1008);
    vi.spyOn(h.core(), "getLeafUsage").mockRejectedValue(Object.assign(new Error("HTTP 429"), { code: "CHAIN" }));
    const v = await h.alerts();
    expect(kinds(v)).toContain("foreign-rotation");
  }, T);
});

describe("the owner's cancel after a thief's propose/cancel/propose is ours", () => {
  it("does not flag the owner's own cancel leaf as foreign, unlocked or locked", async () => {
    const h = await boot(); await h.setup();
    // D-01 attack: the thief proposes, cancels on 1023 and proposes again. R5 (B-08): propose and cancel-only leaves no
    // longer drag the counter forward, so the owner's cancel signs on its next free leaf.
    await h.thiefPropose(1008);
    await h.thiefCancel(1023);
    await h.thiefPropose(1009, FOREIGN2);
    await h.ok({ type: "lock" });
    await h.ok({ type: "unlock", passphrase: PASS });
    const c = await h.ok<any>({ type: "cancelRotationFor", accountId: h.account().id });
    expect(c.phase).toBe("cancelled");
    const q = (await h.ok<any[]>({ type: "getActivity" })).find((a) => a.kind === "rotation-cancelled").leaf as number;
    const root = h.account().keys.find((k: any) => k.epoch === 0).root as string;
    expect(h.storedSigned(root)).toContain(q);
    const usage = await h.core().getLeafUsage(h.account().id);
    expect(usage.localNext).toBeGreaterThan(q);
    expect(usage.usedOnChain).toContain(q);
    expect(usage.signedHere).toContain(q);
    expect(usage.foreign).not.toContain(q);
    expect(usage.foreign).toEqual([1008, 1009, 1023]);
    await h.settle();
    // Whatever the thief burned is reported; our own cancel leaf is never counted among it.
    const burn = (await h.alerts()).alerts.find((a: any) => a.kind === "leaf-burn");
    expect(burn?.extraUses ?? 0).toBe(usage.foreign.length);
    await h.ok({ type: "lock" });
    await h.fireAlarm();
    const lockedBurn = (await h.ok<any>({ type: "getSecurityAlerts" })).alerts.find((a: any) => a.kind === "leaf-burn");
    expect(lockedBurn?.extraUses ?? 0).toBe(usage.foreign.length);
  }, T);
});

describe("B-04 leaf-record fallback cannot absorb a thief's key", () => {
  it("a thief's activated key is key-changed even if a leaf record for its root is planted in storage", async () => {
    const h = await boot(); await h.setup();
    h.acct().epoch = 1n; h.acct().root = FOREIGN.root; h.acct().I = FOREIGN.I;
    const r = FOREIGN.root.slice(2);
    const rec = JSON.stringify({ kind: "qms-pq-leaf", v: 1, root: r, epoch: 1, next: 5, seq: 1, signed: { 0: "0x" + "ab".repeat(32), 1: "0x" + "ab".repeat(32) }, writer: "x", mac: "x" });
    await h.local.set({ ["core:qms-pq/leaf/" + r + "/a"]: rec, ["core:qms-pq/leaf/" + r + "/b"]: rec });
    expect(kinds(await h.alerts())).toContain("key-changed");
  }, T);

  it("holding a leaf record for the chain root never explains leaves missing from its signed map", async () => {
    const h = await boot(); await h.setup();
    const root = h.acct().root as string;
    expect(h.storedSigned(root).length).toBeGreaterThan(0);
    await h.thiefPropose(1008);
    await h.thiefCancel(1023);
    const usage = await h.core().getLeafUsage(h.account().id);
    expect(usage.foreign).toEqual(expect.arrayContaining([1008, 1023]));
    const burn = (await h.alerts()).alerts.find((a: any) => a.kind === "leaf-burn");
    expect(burn?.extraUses).toBe(usage.foreign.length);
  }, T);

  it("the zero-I test-chain fallback does not apply once the chain reports a real key identifier", async () => {
    const h = await boot(); await h.setup();
    const own = { root: h.acct().root, I: h.acct().I };
    h.acct().I = ZERO_I;
    expect(kinds(await h.alerts())).toEqual([]);
    h.acct().root = own.root; h.acct().I = own.I;
    h.acct().epoch = 1n; h.acct().root = FOREIGN.root; h.acct().I = FOREIGN.I;
    expect(kinds(await h.alerts())).toContain("key-changed");
  }, T);
});
