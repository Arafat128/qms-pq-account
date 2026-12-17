// R5 follow-ups: core attribution in the watch, the foreign-signer review, funds codes, pending reconcile, rotation
// gas caps and B-08, backup RPCs and extra bundlers. Real background worker + real WalletCore over FakeNet.
import { afterEach, describe, expect, it, vi } from "vitest";
import { boot, FOREIGN, PASS, RECIPIENT } from "./harness";
import { ACCOUNT_ABI, ENTRYPOINT_V07 } from "@qms-pq/wallet-core";
import { encodeFunctionData } from "../../../packages/wallet-core/node_modules/viem/_esm/index.js";

const STEAL = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: ["0x00000000000000000000000000000000000000bb", 5n * 10n ** 14n, "0x"] });

const T = 90_000;
type H = Awaited<ReturnType<typeof boot>>;
const kinds = (v: any) => v.alerts.map((a: any) => a.kind).sort();

/** Fake JSON-RPC endpoints by URL: chain id, and the EntryPoints a bundler serves. */
function stubEndpoints(map: Record<string, { chainId: number; entryPoints?: string[] }>) {
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const e = map[url];
    if (!e) throw new TypeError("Failed to fetch");
    const { method } = JSON.parse(init.body);
    const result = method === "eth_chainId" ? "0x" + e.chainId.toString(16) : method === "eth_supportedEntryPoints" ? e.entryPoints ?? [] : null;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
  });
}
afterEach(() => { vi.unstubAllGlobals(); });

describe("R5 settings: backup RPCs and extra bundlers", () => {
  it("saves https backup RPCs on chain 19480 and bundlers that serve the EntryPoint, deduplicated", async () => {
    const h = await boot(); await h.setup();
    stubEndpoints({ "https://r2.example": { chainId: 19480 }, "https://b2.example": { chainId: 19480, entryPoints: [ENTRYPOINT_V07] } });
    const v = await h.ok<any>({ type: "updateSettings", rpcFallbackUrls: ["https://r2.example/", "https://r2.example"], bundlerUrls: ["https://b2.example"] });
    expect(v.rpcFallbackUrls).toEqual(["https://r2.example"]);
    expect(v.bundlerUrls).toEqual(["https://b2.example"]);
    expect((await h.ok<any>({ type: "getSettings" })).bundlerUrls).toEqual(["https://b2.example"]);
    expect(await h.ok<any>({ type: "updateSettings", rpcFallbackUrls: [], bundlerUrls: [] })).toMatchObject({ rpcFallbackUrls: [], bundlerUrls: [] });
  }, T);

  it("refuses plain http, the wrong chain, a bundler without the EntryPoint, too many URLs, and a locked wallet", async () => {
    const h = await boot(); await h.setup();
    stubEndpoints({ "https://other.example": { chainId: 1 }, "https://b9.example": { chainId: 19480, entryPoints: ["0x" + "12".repeat(20)] } });
    expect((await h.call({ type: "updateSettings", rpcFallbackUrls: ["http://r2.example"] })).code).toBe("BAD_URL");
    expect((await h.call({ type: "updateSettings", rpcFallbackUrls: ["https://other.example"] })).code).toBe("WRONG_CHAIN");
    expect((await h.call({ type: "updateSettings", rpcFallbackUrls: ["https://down.example"] })).code).toBe("WRONG_CHAIN");
    const b = await h.call({ type: "updateSettings", bundlerUrls: ["https://b9.example"] });
    expect(b.code).toBe("WRONG_CHAIN");
    expect(b.error).toMatch(/EntryPoint/);
    expect((await h.call({ type: "updateSettings", bundlerUrls: ["https://a.example", "https://b.example", "https://c.example", "https://d.example"] })).code).toBe("BAD_REQUEST");
    expect((await h.ok<any>({ type: "getSettings" })).rpcFallbackUrls).toEqual([]);
    await h.ok({ type: "lock" });
    expect((await h.call({ type: "updateSettings", rpcFallbackUrls: [] })).code).toBe("LOCKED");
  }, T);

  it("a tampered stored settings record is cleaned on load (bad URLs dropped, defaults kept)", async () => {
    const h = await boot(); await h.setup();
    h.local.m.set("ext:settings", { rpcUrl: "javascript:alert(1)", bundlerUrl: 5, rpcFallbackUrls: ["https://ok.example", "http://evil.example", 7], bundlerUrls: "x", autoLockMinutes: 9999 });
    const h2 = await boot({ restart: { net: h.net, local: h.local } });
    const s = await h2.ok<any>({ type: "getSettings" });
    expect(s.rpcFallbackUrls).toEqual(["https://ok.example"]);
    expect(s.bundlerUrls).toEqual([]);
    expect(s.rpcUrl).toMatch(/^https:\/\//);
    expect(s.autoLockMinutes).toBe(5);
  }, T);
});

describe("R5 funds by core code", () => {
  it("a raw network failure while reading funds shows Balance unavailable and signs nothing", async () => {
    const h = await boot(); await h.setup();
    (h.net as any).accountFunds = async () => { throw new TypeError("Failed to fetch"); };
    const r = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    expect(r.fundsProblem).toBe("unavailable");
    const before = (await h.ok<any>({ type: "getAccountView" })).leaf.used;
    const s = await h.call({ type: "send", reviewId: r.reviewId });
    expect(s.code).toBe("FUNDS_UNAVAILABLE");
    expect(s.error).toMatch(/^Balance unavailable/);
    expect((await h.ok<any>({ type: "getAccountView" })).leaf.used).toBe(before);
  }, T);
});

async function restart(h: H) {
  await h.call({ type: "checkSecurity" });
  await h.settle();
  const h2 = await boot({ restart: { net: h.net, local: h.local } });
  await h2.settle();
  return h2;
}
async function startup(h: H) {
  const before = h.local.m.get("ext:watchPersist");
  for (const l of h.listeners.startup) l();
  for (let i = 0; i < 100 && h.local.m.get("ext:watchPersist") === before; i++) await h.settle();
  await h.settle();
  return h.ok<any>({ type: "getSecurityAlerts" });
}

describe("R5 watch: unverified (amber ?) vs foreign (red !)", () => {
  it("unlocked: unreadable logs make the wallet's own used leaves unverified, never a key compromise", async () => {
    const h = await boot(); await h.setup();
    (h.net as any).landedUserOps = async () => { throw new Error("HTTP 429"); };
    const v = await h.alerts();
    expect(kinds(v)).toEqual(["leaf-unverified"]);
    expect(v.alerts[0].extraUses).toBeGreaterThan(0);
    expect(h.badge.text).toBe("?");
    expect(h.notifications.some((n) => /Couldn't verify/.test(n.title))).toBe(true);
    for (const n of h.notifications) expect(n.message).not.toMatch(/eth_|HTTP|429|\.env|C:\\/);
    // A leaf this wallet never bound is foreign on complete evidence (the nonce), logs or not: red.
    h.burn(700);
    const w = await h.alerts();
    expect(kinds(w)).toEqual(["leaf-burn", "leaf-unverified"]);
    expect(w.alerts.find((a: any) => a.kind === "leaf-burn").extraUses).toBe(1);
    expect(h.badge.text).toBe("!");
    // Logs readable again: the amber note clears, the burn stays.
    delete (h.net as any).landedUserOps;
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
  }, T);

  it("locked: unreadable logs give amber leaf-unverified for bound leaves; an unbound used leaf is red leaf-burn", async () => {
    const h = await boot(); await h.setup();
    await h.ok({ type: "lock" });
    h.hooks.landedReadError = new Error("HTTP 429");
    await h.fireAlarm();
    let v = await h.ok<any>({ type: "getSecurityAlerts" });
    expect(kinds(v)).toEqual(["leaf-unverified"]);
    expect(h.badge.text).toBe("?");
    h.burn(5);
    await h.fireAlarm();
    v = await h.ok<any>({ type: "getSecurityAlerts" });
    expect(kinds(v)).toEqual(["leaf-burn", "leaf-unverified"]);
    expect(h.badge.text).toBe("!");
    h.hooks.landedReadError = null;
    await h.fireAlarm();
    expect(kinds(await h.ok<any>({ type: "getSecurityAlerts" }))).toEqual(["leaf-burn"]);
  }, T);

  it("locked: the wallet's own landed sends are ours (no alert) when the logs are readable", async () => {
    const h = await boot(); await h.setup();
    expect((await h.send()).ok).toBe(true);
    await h.ok({ type: "lock" });
    await h.fireAlarm();
    expect(kinds(await h.ok<any>({ type: "getSecurityAlerts" }))).toEqual([]);
    expect(h.badge.text).toBe("");
  }, T);
});

describe("R5 review MED: a planted on-disk watch copy cannot hide a thief's rotation after a restart", () => {
  it("PoC: the attacker's key planted as 'your prepared key' still raises the red alert while locked", async () => {
    const h = await boot(); await h.setup();
    await h.ok({ type: "lock" });
    await h.call({ type: "checkSecurity" });
    await h.settle();
    const copy = structuredClone(h.local.m.get("ext:watchPersist") as any);
    copy.accounts[0].pendingKey = { I: FOREIGN.I.toLowerCase(), root: FOREIGN.root.toLowerCase() };
    copy.notified = [];
    h.local.m.set("ext:watchPersist", copy);
    const h2 = await boot({ restart: { net: h.net, local: h.local } });
    await h2.settle();
    h.foreignPropose(1008, false, FOREIGN);
    const v = await startup(h2);
    expect(v.verified).toBe(false);
    const f = v.alerts.find((a: any) => a.kind === "foreign-rotation");
    expect(f).toBeTruthy();
    expect(f.unconfirmed).toBe(true);
    expect(h2.badge.text).toBe("!");
  }, T);

  it("the owner's own pending rotation shows as unconfirmed while locked after a restart, and clears on unlock", async () => {
    const h = await boot(); await h.setup();
    expect((await h.propose()).phase).toBe("proposed");
    await h.ok({ type: "lock" });
    const h2 = await restart(h);
    const v = await startup(h2);
    expect(v.alerts.find((a: any) => a.kind === "foreign-rotation")?.unconfirmed).toBe(true);
    await h2.ok({ type: "unlock", password: PASS });
    const u = await h2.ok<any>({ type: "checkSecurity" });
    expect(u.verified).toBe(true);
    expect(kinds(u)).toEqual([]);
    expect(h2.badge.text).toBe("");
  }, T);

  it("a planted burn dismissal and baseline do not mute key use after a restart", async () => {
    const h = await boot(); await h.setup();
    await h.ok({ type: "lock" });
    await h.call({ type: "checkSecurity" });
    await h.settle();
    const copy = structuredClone(h.local.m.get("ext:watchPersist") as any);
    const id = copy.accounts[0].id;
    copy.state[id] = { ...copy.state[id], burnAck: { epoch: 0, extra: 1000 }, baseline: { epoch: 50, chainUsed: 0, highestUsed: -1, localNext: 0, at: 1 } };
    h.local.m.set("ext:watchPersist", copy);
    const h2 = await boot({ restart: { net: h.net, local: h.local } });
    await h2.settle();
    h.burn(5, 6);
    const v = await startup(h2);
    expect(kinds(v)).toEqual(["leaf-burn"]);
    await h2.ok({ type: "unlock", password: PASS });
    const u = await h2.ok<any>({ type: "checkSecurity" });
    expect(kinds(u)).toEqual(["leaf-burn"]);
  }, T);
});

/** The core flags unbound used leaves when it first syncs a key in an unlock session (on the first send attempt). */
async function relock(h: any) {
  await h.ok({ type: "lock" });
  await h.ok({ type: "unlock", password: PASS });
  await h.alerts();
}

async function backupDone(h: any) {
  const first = await h.call({ type: "executeRotation" });
  expect(first.code).toBe("BACKUP_REQUIRED");
  await h.ok({ type: "exportBackup" });
  await h.ok({ type: "confirmBackup" });
}

describe("R5-1 FOREIGN_SIGNER review: acknowledge behind an exact confirm; rotation stays available", () => {
  it("pauses sends after a foreign key use, lists it, and resumes only after the exact list is confirmed", async () => {
    const h = await boot(); await h.setup();
    await h.thief(700, STEAL);
    await relock(h);
    const s = await h.send();
    expect(s.code).toBe("FOREIGN_SIGNER");
    expect(s.error).toMatch(/paused/);
    expect(await h.ok<any>({ type: "getForeignLeafAlert" })).toEqual({ flagged: [700], acknowledged: [], unverified: [], rpcDisagreement: false });
    // No confirm flag, a different list, or a locked wallet: nothing is acknowledged.
    expect((await h.call({ type: "acknowledgeForeignLeaves", leaves: [700] })).code).toBe("BAD_REQUEST");
    expect((await h.call({ type: "acknowledgeForeignLeaves", leaves: [700, 701], confirm: true })).code).toBe("ALERT_CHANGED");
    expect((await h.call({ type: "acknowledgeForeignLeaves", leaves: [700, 700], confirm: true })).code).toBe("BAD_REQUEST");
    expect((await h.ok<any>({ type: "getForeignLeafAlert" })).flagged).toEqual([700]);
    expect(await h.ok<any>({ type: "acknowledgeForeignLeaves", leaves: [700], confirm: true })).toEqual({ cleared: 1 });
    const after = await h.ok<any>({ type: "getForeignLeafAlert" });
    expect(after, JSON.stringify(after)).toEqual({ flagged: [], acknowledged: [700], unverified: [], rpcDisagreement: false });
    expect((await h.send()).ok).toBe(true);
    await h.ok({ type: "lock" });
    expect((await h.call({ type: "acknowledgeForeignLeaves", leaves: [700], confirm: true })).code).toBe("LOCKED");
  }, T);

  it("a new foreign use after the review appears in the list again; key rotation works while sends are paused", async () => {
    const h = await boot(); await h.setup();
    await h.thief(700, STEAL);
    await relock(h);
    expect((await h.send()).code).toBe("FOREIGN_SIGNER");
    await h.ok({ type: "acknowledgeForeignLeaves", leaves: (await h.ok<any>({ type: "getForeignLeafAlert" })).flagged, confirm: true });
    await h.thief(701, STEAL);
    await relock(h);
    expect((await h.send()).code).toBe("FOREIGN_SIGNER");
    expect((await h.ok<any>({ type: "getForeignLeafAlert" })).flagged).toEqual([701]);
    expect((await h.propose()).phase).toBe("proposed");
  }, T);
});

describe("R5-3 pending sends are reconciled by an alarm while unlocked", () => {
  it("registers the alarm, clears a send whose leaf someone else used, and reports the last check", async () => {
    const h = await boot(); await h.setup();
    expect(h.alarms.get("qms-pending-reconcile")?.periodInMinutes).toBe(10);
    h.net.dropNext = 1;
    const sent = await h.send();
    expect(sent.data.status).toBe("pending");
    expect((await h.ok<any>({ type: "getPendingSends" })).items.length).toBe(1);
    await h.thief(sent.data.leaf, STEAL);
    for (const l of h.listeners.alarm) l({ name: "qms-pending-reconcile" });
    await h.settle(); await h.settle();
    const p = await h.ok<any>({ type: "getPendingSends" });
    expect(p.items.length).toBe(0);
    expect(p.lastCheck).toMatchObject({ cleared: 1, held: 0, foreign: true, unattributed: false, incomplete: false });
    expect(typeof p.lastCheck.at).toBe("number");
    // The cleared leaf was someone else's: the core flags it, which pauses sends.
    expect((await h.ok<any>({ type: "getForeignLeafAlert" })).flagged).toEqual([sent.data.leaf]);
  }, T);

  it("does nothing while locked", async () => {
    const h = await boot(); await h.setup();
    h.net.dropNext = 1;
    await h.send();
    await h.ok({ type: "lock" });
    const spy = vi.spyOn(h.core(), "reconcileAllPendingSends");
    for (const l of h.listeners.alarm) l({ name: "qms-pending-reconcile" });
    await h.settle();
    expect(spy).not.toHaveBeenCalled();
  }, T);
});

describe("R5 rotation screen: B-08 proposal slots, gas caps (V2.2 and V2.3), capped messages", () => {
  it("proposeBlocked only when all 8 proposal slots are used, and executeRotation then says so", async () => {
    const h = await boot(); await h.setup();
    h.burn(1008, 1009, 1010, 1011, 1012, 1013, 1014);
    expect((await h.ok<any>({ type: "getRotation" })).proposeBlocked).toBe(false);
    h.burn(1015);
    expect((await h.ok<any>({ type: "getRotation" })).proposeBlocked).toBe(true);
    await backupDone(h);
    const r = await h.call({ type: "executeRotation" });
    expect(r.code).toBe("PROPOSE_BLOCKED");
    expect(r.error).toMatch(/All 8 proposal slots/);
  }, T);

  it("shows the rotation cap and the highest fee a cancel / proposal fits, on V2.2 (normal cap) and V2.3 (own cap)", async () => {
    const h = await boot(); await h.setup();
    const v22 = (await h.ok<any>({ type: "getRotation" })).gasCaps;
    expect(v22.onChainRotationCap).toBe(false);
    expect(BigInt(v22.rotationCapWei)).toBe(h.acct().gasCapWei);
    expect(BigInt(v22.cancelMaxFeePerGasWei)).toBeGreaterThan(BigInt(v22.proposeMaxFeePerGasWei));
    h.acct().rotationFloorWei = 5n * 10n ** 16n;
    const v23 = (await h.ok<any>({ type: "getRotation" })).gasCaps;
    expect(v23.onChainRotationCap).toBe(true);
    expect(BigInt(v23.rotationCapWei)).toBe(5n * 10n ** 16n);
    expect(BigInt(v23.cancelMaxFeePerGasWei)).toBeGreaterThan(BigInt(v22.cancelMaxFeePerGasWei));
    expect((await h.ok<any>({ type: "getRotation" })).urgency).toBe("none");
  }, T);

  it("a fee above the rotation cap refuses the proposal with ROTATION_GAS_CAPPED and signs nothing", async () => {
    const h = await boot(); await h.setup();
    await backupDone(h);
    const used = (await h.ok<any>({ type: "getAccountView" })).leaf.used;
    h.net.maxFee = 10n ** 13n;
    const r = await h.call({ type: "executeRotation" });
    expect(r.code).toBe("ROTATION_GAS_CAPPED");
    expect(r.error).toMatch(/rotation gas cap/);
    expect(r.error).not.toMatch(/wei/);
    expect((await h.ok<any>({ type: "getAccountView" })).leaf.used).toBe(used);
  }, T);
});

describe("R5 real core 469a791/5bc3331: recovery summary, restore, recover from chain", () => {
  it("recoveryLines says how many keys were skipped and that rotating and cancelling still work", async () => {
    const { recoveryLines, RESTORE_ROTATION_TEXT } = await import("../src/ui/copy");
    expect(recoveryLines({ skippedLeaves: 3, blockedProposeLeaves: [], blockedCancelLeaves: [] })).toEqual(["Skipped 3 one-time keys for safety after restore.", RESTORE_ROTATION_TEXT]);
    expect(recoveryLines({ skippedLeaves: 1, blockedProposeLeaves: [1008], blockedCancelLeaves: [] })[0]).toBe("Skipped 1 one-time key for safety after restore.");
    expect(recoveryLines({ skippedLeaves: 0, blockedProposeLeaves: [1008, 1009], blockedCancelLeaves: [] }).join(" ")).toMatch(/2 proposal slots are held back on this device.*you can still rotate your key/);
    expect(recoveryLines({ skippedLeaves: 2, blockedProposeLeaves: [], blockedCancelLeaves: [1016] }).join(" ")).not.toMatch(/cancel-only/);
    expect(RESTORE_ROTATION_TEXT).toBe("You can still rotate your key and cancel a pending key change from this device.");
  });

  it("recoverLeafState returns the summary and the state keeps it for the owner", async () => {
    const h = await boot(); await h.setup();
    const r = await h.ok<any>({ type: "recoverLeafState" });
    expect(Object.keys(r).sort()).toEqual(["blockedCancelLeaves", "blockedProposeLeaves", "skippedLeaves"]);
    expect(r.blockedCancelLeaves).toEqual([]);
    const st = await h.ok<any>({ type: "getState" });
    expect(st.recovery === null || typeof st.recovery.skippedLeaves === "number").toBe(true);
    await h.ok({ type: "lock" });
    expect((await h.call({ type: "recoverLeafState" })).code).toBe("LOCKED");
  }, T);

  it("restoring a backup reports the recovery summary and marks the device as restored", async () => {
    const h = await boot(); await h.setup();
    const b = await h.ok<any>({ type: "exportBackup" });
    const h2 = await boot();
    const words = (await h.ok<any>({ type: "revealRecoveryPhrase", password: PASS })).words.join(" ");
    const st = await h2.ok<any>({ type: "importBackup", blob: b.blob, phrase: words, password: PASS, merge: false });
    expect(st.restoredDevice).toBe(true);
    expect(st.recovery === null || Array.isArray(st.recovery.blockedProposeLeaves)).toBe(true);
    if (st.recovery) expect(st.recovery.blockedCancelLeaves).toEqual([]);
  }, T);
});
