// E-04 regression: swaps show price impact against a tiny trade on the same route, warn from 3%, and the review
// carries the figure the screen uses to require a separate confirmation from 10%.
import { afterEach, expect, it, vi } from "vitest";
import { boot } from "./harness";
import { DEFAULT_TOKENS } from "../src/shared/tokens";
import { priceImpactBps, referenceAmount } from "../src/shared/swap";

const USDC = DEFAULT_TOKENS.find((t) => t.symbol === "USDC")!;
const WQMS = DEFAULT_TOKENS.find((t) => t.symbol === "WQMS")!;
const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const orig = globalThis.fetch;
afterEach(() => { globalThis.fetch = orig; vi.restoreAllMocks(); });

/** A constant-product pool: 100,000 USDC and 200,000 WQMS, 0.3% fee. */
function pool() {
  const rIn = 100_000_000_000n, rOut = 200_000n * 10n ** 18n;
  globalThis.fetch = (async (url: any, init?: any) => {
    if (String(url).includes("/api/v2/")) return new Response("[]", { status: 200 });
    const body = JSON.parse(String(init?.body ?? "[]"));
    const one = (r: any) => {
      const d = String(r.params?.[0]?.data ?? "");
      let result: any = "0x";
      if (r.method === "eth_getCode") result = "0x60806040";
      else if (r.method === "eth_call") {
        if (d.startsWith("0x70a08231")) result = "0x" + word(10n ** 15n);
        else if (d.startsWith("0xdd62ed3e")) result = "0x" + word(10n ** 30n);
        else if (d.startsWith("0xd06ca61f")) {
          const i = BigInt("0x" + d.slice(10, 74));
          result = "0x" + word(32) + word(2) + word(i) + word((i * 997n * rOut) / (rIn * 1000n + i * 997n));
        }
      }
      return { jsonrpc: "2.0", id: r.id, result };
    };
    return { ok: true, status: 200, json: async () => (Array.isArray(body) ? body.map(one) : one(body)) } as any;
  }) as any;
}

it("computes price impact in basis points", () => {
  expect(priceImpactBps(1000n, 2000n, 1n, 2n)).toBe(0);
  expect(priceImpactBps(1000n, 1800n, 1n, 2n)).toBe(1000);
  expect(priceImpactBps(1000n, 100n, 1n, 2n)).toBe(9500);
  expect(priceImpactBps(0n, 1n, 1n, 1n)).toBeNull();
  expect(referenceAmount(5_000_000_000n)).toBe(5000n);
});

it("a small swap shows almost no impact; a swap of half the pool shows a very high one", async () => {
  pool();
  const h = await boot();
  await h.setup();
  const small = await h.ok<any>({ type: "getSwapQuote", tokenIn: USDC.address, tokenOut: WQMS.address, amount: "10", slippageBps: 50 });
  expect(small.priceImpactBps).toBeLessThan(300);
  const big = await h.ok<any>({ type: "reviewSwap", tokenIn: USDC.address, tokenOut: WQMS.address, amount: "50000", slippageBps: 50 });
  expect(big.priceImpactBps).toBeGreaterThan(3000);
  const mid = await h.ok<any>({ type: "reviewSwap", tokenIn: USDC.address, tokenOut: WQMS.address, amount: "5000", slippageBps: 50 });
  expect(mid.priceImpactBps).toBeGreaterThanOrEqual(300);
}, 120_000);

it("price impact is unknown, not zero, when the reference quote can't be read", async () => {
  pool();
  const good = globalThis.fetch;
  let quotes = 0;
  globalThis.fetch = (async (url: any, init?: any) => {
    const body = JSON.parse(String(init?.body ?? "[]"));
    if (Array.isArray(body) && body.some((r: any) => String(r.params?.[0]?.data ?? "").startsWith("0xd06ca61f")) && ++quotes > 1) throw new Error("rpc down");
    return good(url, init);
  }) as any;
  const h = await boot();
  await h.setup();
  const q = await h.ok<any>({ type: "getSwapQuote", tokenIn: USDC.address, tokenOut: WQMS.address, amount: "10", slippageBps: 50 });
  expect(q.priceImpactBps).toBeNull();
}, 120_000);
