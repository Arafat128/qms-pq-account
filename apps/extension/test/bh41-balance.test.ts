// BH-41 regressions for v1.2.0 balance cache / display.
import { afterEach, describe, expect, it, vi } from "vitest";
import { boot, PASS } from "./harness";
import { BalanceCache, SESSION_BALANCE_KEY, type BalanceSnapshot, type SessionBalanceStore } from "../src/background/balanceCache";

const T = 120_000;
const orig = globalThis.fetch;
afterEach(() => { globalThis.fetch = orig; vi.restoreAllMocks(); });
const word = (n: bigint | number) => "0x" + BigInt(n).toString(16).padStart(64, "0");

interface Ctl { native: bigint; hold: Promise<void> | null; calls: number }
function mockRpc(c: Ctl) {
  globalThis.fetch = (async (url: any, init?: any) => {
    if (String(url).includes("/api/v2/")) return { ok: true, status: 200, json: async () => [] } as any;
    const body = JSON.parse(String(init?.body ?? "[]"));
    const one = async (r: any) => {
      const d = String(r.params?.[0]?.data ?? "");
      let result: any = "0x";
      if (r.method === "eth_getBalance") { c.calls++; const v = c.native; if (c.hold) await c.hold; result = "0x" + v.toString(16); }
      else if (r.method === "eth_call" && d.startsWith("0x70a08231")) result = word(5n);
      else if (r.method === "eth_chainId") result = "0x4c18";
      return { jsonrpc: "2.0", id: r.id, result };
    };
    const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
    return { ok: true, status: 200, json: async () => out } as any;
  }) as any;
}

describe("BH-41 balance cache", () => {
  it("BC-01 locking the wallet wipes the session balance cache", async () => {
    const c: Ctl = { native: 10n ** 18n, hold: null, calls: 0 };
    mockRpc(c);
    const h = await boot(); await h.setup();
    await h.ok({ type: "getAccountView" });
    await h.settle();
    expect(h.session.m.has(SESSION_BALANCE_KEY)).toBe(true);
    await h.ok({ type: "lock" });
    await h.settle();
    expect(h.session.m.has(SESSION_BALANCE_KEY)).toBe(false);
  }, T);

  it("BC-01 a balance read that finishes after lock does not repopulate the cache", async () => {
    const c: Ctl = { native: 10n ** 18n, hold: null, calls: 0 };
    mockRpc(c);
    const h = await boot(); await h.setup();
    let release!: () => void;
    c.hold = new Promise<void>((r) => { release = r; });
    const pending = h.call({ type: "getAccountView" });
    await new Promise((r) => setTimeout(r, 50));
    await h.ok({ type: "lock" });
    c.hold = null;
    release();
    await pending;
    await h.settle();
    expect(h.session.m.has(SESSION_BALANCE_KEY)).toBe(false);
  }, T);
});

function memoryStore(): SessionBalanceStore & { data: Record<string, BalanceSnapshot> } {
  const store = {
    data: {} as Record<string, BalanceSnapshot>,
    async read() { return { ...store.data }; },
    async write(map: Record<string, BalanceSnapshot>) { store.data = { ...map }; },
    async clear() { store.data = {}; },
  };
  return store;
}

describe("BH-41 cache unit", () => {
  it("BC-02 a slow pre-send refresh must not overwrite the post-send balance", async () => {
    const cache = new BalanceCache(memoryStore());
    let releaseA!: (v: any) => void;
    const a = cache.refresh("acct", () => new Promise((r) => { releaseA = r; }));
    await new Promise((r) => setTimeout(r, 10)); // let the fetch start
    cache.invalidate("acct"); // send finished
    const b = await cache.refresh("acct", async () => ({ balanceWei: "5", tokens: {} }));
    expect(b.balanceWei).toBe("5");
    releaseA({ balanceWei: "10", tokens: {} });
    await a;
    expect(cache.getCached("acct")?.balanceWei).toBe("5");
  });

  it("BC-01 unit: refresh finishing after clear does not repopulate", async () => {
    const store = memoryStore();
    const cache = new BalanceCache(store);
    let release!: (v: any) => void;
    const a = cache.refresh("acct", () => new Promise((r) => { release = r; }));
    await Promise.resolve(); await Promise.resolve();
    cache.clear();
    release({ balanceWei: "10", tokens: {} });
    await a;
    await Promise.resolve();
    expect(cache.getCached("acct")).toBeNull();
    expect(store.data).toEqual({});
  });
});

describe("BH-41 popup fallback", () => {
  it("BC-03 the popup remembers the latest good balance so a failed refresh falls back to it", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/ui/popup/PopupApp.tsx", import.meta.url), "utf8");
    const loadView = src.slice(src.indexOf("const loadView"), src.indexOf("useEffect(() => {\n    const nextAcct"));
    // Wiring check (no DOM test runner here): after a successful read, the fallback must be updated to that value.
    expect(loadView).toMatch(/next\.balanceWei !== null\) setCachedBalanceWei\(next\.balanceWei\)/);
  });
});
