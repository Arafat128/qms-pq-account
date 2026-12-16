// R5 follow-ups: core attribution in the watch, the foreign-signer review, funds codes, pending reconcile, rotation
// gas caps and B-08, backup RPCs and extra bundlers. Real background worker + real WalletCore over FakeNet.
import { afterEach, describe, expect, it, vi } from "vitest";
import { boot, PASS, RECIPIENT } from "./harness";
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
