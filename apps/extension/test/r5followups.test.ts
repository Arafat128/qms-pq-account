// R5 follow-ups: core attribution in the watch, the foreign-signer review, funds codes, pending reconcile, rotation
// gas caps and B-08, backup RPCs and extra bundlers. Real background worker + real WalletCore over FakeNet.
import { afterEach, describe, expect, it, vi } from "vitest";
import { boot, FOREIGN, PASS, RECIPIENT } from "./harness";
import { ENTRYPOINT_V07 } from "@qms-pq/wallet-core";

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
    await h2.ok({ type: "unlock", passphrase: PASS });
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
    await h2.ok({ type: "unlock", passphrase: PASS });
    const u = await h2.ok<any>({ type: "checkSecurity" });
    expect(kinds(u)).toEqual(["leaf-burn"]);
  }, T);
});
