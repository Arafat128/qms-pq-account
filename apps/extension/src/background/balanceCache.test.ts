import { afterEach, describe, expect, it, vi } from "vitest";
import { BalanceCache, type BalanceSnapshot, type SessionBalanceStore } from "./balanceCache";
import { fetchAccountBalances } from "../core/chain";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function memoryStore(initial: Record<string, BalanceSnapshot> = {}): SessionBalanceStore & { data: Record<string, BalanceSnapshot> } {
  const store = {
    data: { ...initial },
    async read() { return { ...store.data }; },
    async write(map: Record<string, BalanceSnapshot>) { store.data = { ...map }; },
    async clear() { store.data = {}; },
  };
  return store;
}

describe("BalanceCache and batched balance reads", () => {
  it("cache-then-refresh: serves cached snapshot immediately on hydrate and updates after refresh", async () => {
    const store = memoryStore({
      acct1: { balanceWei: "1000", tokens: { "0xaa": "50" }, updatedAt: 1000 },
    });
    let now = 2000;
    const cache = new BalanceCache(store, () => now);
    await cache.hydrate();

    // Instant cached read
    expect(cache.getCached("acct1")).toEqual({ balanceWei: "1000", tokens: { "0xaa": "50" }, updatedAt: 1000 });

    // Background refresh updates cache
    now = 5000;
    const fresh = await cache.refresh("acct1", async () => ({
      balanceWei: "2500",
      tokens: { "0xaa": "90" },
    }));
    expect(fresh.balanceWei).toBe("2500");
    expect(fresh.tokens["0xaa"]).toBe("90");
    expect(cache.getCached("acct1")?.balanceWei).toBe("2500");
    expect(store.data.acct1?.balanceWei).toBe("2500");
  });

  it("deduplicates concurrent in-flight refreshes for the same account", async () => {
    const cache = new BalanceCache();
    let calls = 0;
    let resolveFetch!: (v: { balanceWei: string; tokens: Record<string, string> }) => void;
    const fetcher = () => {
      calls++;
      return new Promise<{ balanceWei: string; tokens: Record<string, string> }>((r) => { resolveFetch = r; });
    };

    const promises = [
      cache.refresh("acct1", fetcher),
      cache.refresh("acct1", fetcher),
      cache.refresh("acct1", fetcher),
      cache.refresh("acct1", fetcher),
      cache.refresh("acct1", fetcher),
    ];
    // Wait a microtask for hydrate()
    await Promise.resolve();
    resolveFetch({ balanceWei: "777", tokens: { "0xbb": "123" } });
    const results = await Promise.all(promises);

    expect(calls).toBe(1);
    for (const r of results) expect(r.balanceWei).toBe("777");
  });

  it("preserves last cached balance when a refresh returns null fields", async () => {
    const store = memoryStore({
      acct1: { balanceWei: "999", tokens: { "0xaa": "42" }, updatedAt: 1000 },
    });
    const cache = new BalanceCache(store, () => 2000);
    await cache.hydrate();

    const fresh = await cache.refresh("acct1", async () => ({
      balanceWei: null,
      tokens: { "0xaa": null },
    }));
    expect(fresh.balanceWei).toBeNull();
    // Cached value is preserved so UI can keep showing it alongside a retry affordance
    expect(cache.getCached("acct1")?.balanceWei).toBe("999");
    expect(cache.getCached("acct1")?.tokens["0xaa"]).toBe("42");
  });

  it("clears both memory and session store on lock", async () => {
    const store = memoryStore({
      acct1: { balanceWei: "999", tokens: {}, updatedAt: 1000 },
    });
    const cache = new BalanceCache(store);
    await cache.hydrate();
    expect(cache.getCached("acct1")).not.toBeNull();
    cache.clear();
    expect(cache.getCached("acct1")).toBeNull();
    expect(store.data).toEqual({});
  });

  it("fetchAccountBalances batches eth_getBalance and all ERC-20 balanceOf calls in one HTTP request", async () => {
    const bodies: unknown[] = [];
    globalThis.fetch = vi.fn(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify([
        { jsonrpc: "2.0", id: 1, result: "0xde0b6b3a7640000" },
        { jsonrpc: "2.0", id: 2, result: "0x00000000000000000000000000000000000000000000000000000000000f4240" },
        { jsonrpc: "2.0", id: 3, result: "0x00000000000000000000000000000000000000000000000000000000001e8480" },
      ]), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await fetchAccountBalances(
      "https://rpc.primary",
      "0xf8892d608E2c3b1CdA76aF117AA4373c263015b8",
      [
        "0xDd4D61DF875cc613E1372c78827a5F4C2741bf11",
        "0x5D1386fC130143F92511bC2D18124D3E414ed429",
      ],
      undefined,
      { attempts: 1, baseDelayMs: 0 },
    );

    expect(bodies).toHaveLength(1);
    const reqBatch = bodies[0] as { method: string }[];
    expect(reqBatch.map((c) => c.method)).toEqual(["eth_getBalance", "eth_call", "eth_call"]);
    expect(res.balanceWei).toBe("1000000000000000000");
    expect(res.tokens["0xdd4d61df875cc613e1372c78827a5f4c2741bf11"]).toBe("1000000");
    expect(res.tokens["0x5d1386fc130143f92511bc2d18124d3e414ed429"]).toBe("2000000");
  });
});
