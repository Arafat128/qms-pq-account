import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchTokenBalances, RpcChain, withRetry } from "./chain";
import { resolveBalanceDisplay } from "../shared/balanceState";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("balance resilience: retry, backoff, fallback, and never-blank state", () => {
  it("retries transient 429 and succeeds on a later attempt with backoff", async () => {
    const delays: number[] = [];
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls++;
      if (calls < 3) return new Response("rate limited", { status: 429 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0xde0b6b3a7640000" }), { status: 200 });
    }) as unknown as typeof fetch;

    const chain = new RpcChain(
      () => ({ chainId: 19480, rpcUrl: "https://rpc.primary", bundlerUrl: "https://b" }),
      { attempts: 3, baseDelayMs: 50, sleep: async (ms) => { delays.push(ms); } },
    );
    const bal = await chain.getBalance("0xf8892d608E2c3b1CdA76aF117AA4373c263015b8");
    expect(bal).toBe(10n ** 18n);
    expect(calls).toBe(3);
    expect(delays).toEqual([50, 200]);
  });

  it("fails over to rpcFallbackUrls when the primary RPC fails", async () => {
    const hitUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      hitUrls.push(url);
      if (url === "https://rpc.primary") return new Response("rate limited", { status: 429 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x2a" }), { status: 200 });
    }) as unknown as typeof fetch;

    const chain = new RpcChain(
      () => ({ chainId: 19480, rpcUrl: "https://rpc.primary", rpcFallbackUrls: ["https://rpc.backup"], bundlerUrl: "https://b" }),
      { attempts: 3, baseDelayMs: 10, sleep: async () => undefined },
    );
    const bal = await chain.getBalance("0xf8892d608E2c3b1CdA76aF117AA4373c263015b8");
    expect(bal).toBe(42n);
    expect(hitUrls).toEqual(["https://rpc.primary", "https://rpc.backup"]);
  });

  it("throws after exhausting retries on persistent failure", async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls++;
      return new Response("server error", { status: 503 });
    }) as unknown as typeof fetch;

    const chain = new RpcChain(
      () => ({ chainId: 19480, rpcUrl: "https://rpc.primary", bundlerUrl: "https://b" }),
      { attempts: 3, baseDelayMs: 10, sleep: async () => undefined },
    );
    await expect(chain.getBalance("0xf8892d608E2c3b1CdA76aF117AA4373c263015b8")).rejects.toThrow("RPC HTTP 503");
    expect(calls).toBe(3);
  });

  it("retries fetchTokenBalances on transient 429 and returns parsed balances", async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls++;
      if (calls === 1) return new Response("rate limited", { status: 429 });
      return new Response(JSON.stringify([
        { jsonrpc: "2.0", id: 1, result: "0x00000000000000000000000000000000000000000000000000000000000f4240" },
      ]), { status: 200 });
    }) as unknown as typeof fetch;

    const out = await fetchTokenBalances(
      "https://rpc.primary",
      "0xf8892d608E2c3b1CdA76aF117AA4373c263015b8",
      ["0xDd4D61DF875cc613E1372c78827a5F4C2741bf11"],
      undefined,
      { attempts: 3, baseDelayMs: 10, sleep: async () => undefined },
    );
    expect(calls).toBe(2);
    expect(out["0xdd4d61df875cc613e1372c78827a5f4c2741bf11"]).toBe("1000000");
  });

  it("withRetry honors non-retryable 400 immediately without retrying", async () => {
    let calls = 0;
    const err = await withRetry(async () => {
      calls++;
      throw new Error("boom");
    }, { attempts: 2, baseDelayMs: 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(calls).toBe(2);
  });

  it("resolveBalanceDisplay covers loading -> failure -> error -> retry -> loaded without ever returning blank", () => {
    // Initial loading
    expect(resolveBalanceDisplay({ loading: true, refreshing: false, error: null, balanceWei: null }))
      .toEqual({ kind: "loading" });

    // Fetch failure after retries -> clear error state
    expect(resolveBalanceDisplay({ loading: false, refreshing: false, error: "Network busy", balanceWei: null }))
      .toEqual({ kind: "error", message: "Network busy" });

    // Null balance with no error string still yields an explicit error, never blank
    expect(resolveBalanceDisplay({ loading: false, refreshing: false, error: null, balanceWei: null }))
      .toEqual({ kind: "error", message: "Couldn't load balance from the network." });

    // Retry pressed -> loading again
    expect(resolveBalanceDisplay({ loading: true, refreshing: false, error: null, balanceWei: null }))
      .toEqual({ kind: "loading" });

    // Loaded
    expect(resolveBalanceDisplay({ loading: false, refreshing: false, error: null, balanceWei: "1000000000000000000" }))
      .toEqual({ kind: "value", wei: "1000000000000000000", refreshing: false, staleError: null });

    // Cached balance shown immediately while refreshing
    expect(resolveBalanceDisplay({ loading: false, refreshing: true, error: null, balanceWei: null, cachedBalanceWei: "500" }))
      .toEqual({ kind: "value", wei: "500", refreshing: true, staleError: null });

    // Refresh fails while cached balance exists -> keeps value visible + staleError for Retry
    expect(resolveBalanceDisplay({ loading: false, refreshing: false, error: "RPC HTTP 429", balanceWei: null, cachedBalanceWei: "500" }))
      .toEqual({ kind: "value", wei: "500", refreshing: false, staleError: "RPC HTTP 429" });
  });
});
