import { afterEach, expect, it, vi } from "vitest";
import { decodeFunctionData } from "../../../packages/wallet-core/node_modules/viem/_esm/index.js";
import { ACCOUNT_ABI } from "../../../packages/wallet-core/src/userop.ts";
import { boot } from "./harness";
import { DEFAULT_TOKENS } from "../src/shared/tokens";
import { SwapReview, SwapSent } from "../src/ui/popup/screens/Swap";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const USDC = DEFAULT_TOKENS.find((t) => t.symbol === "USDC")!;
const WQMS = DEFAULT_TOKENS.find((t) => t.symbol === "WQMS")!;
const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const orig = globalThis.fetch;
afterEach(() => { globalThis.fetch = orig; vi.restoreAllMocks(); });

function mockSwap(o: { allowance?: bigint; out?: bigint }) {
  globalThis.fetch = (async (url: any, init?: any) => {
    if (String(url).includes("/api/v2/")) return new Response("[]", { status: 200 });
    const body = JSON.parse(String(init?.body ?? "[]"));
    const one = (r: any) => {
      const d = String(r.params?.[0]?.data ?? "");
      let result: any = "0x";
      if (r.method === "eth_getCode") result = "0x60806040";
      else if (r.method === "eth_call") {
        if (d.startsWith("0x70a08231")) result = "0x" + word(50_000_000n);
        else if (d.startsWith("0xdd62ed3e")) result = "0x" + word(o.allowance ?? 0n);
        else if (d.startsWith("0xd06ca61f")) {
          const amountIn = BigInt("0x" + d.slice(10, 74));
          result = "0x" + word(32) + word(2) + word(amountIn) + word(o.out ?? 2_000_000n);
        }
      }
      return { jsonrpc: "2.0", id: r.id, result };
    };
    return { ok: true, status: 200, json: async () => Array.isArray(body) ? body.map(one) : one(body) } as any;
  }) as any;
}

function selector(op: any) {
  const call = decodeFunctionData({ abi: ACCOUNT_ABI, data: op.callData });
  return String((call.args as [string, bigint, string])[2]).slice(0, 10).toLowerCase();
}


it.each([
  ["network", new TypeError("Failed to fetch"), "NETWORK_UNAVAILABLE", /connect to the network/i],
  ["timeout", new DOMException("The operation was aborted due to timeout", "TimeoutError"), "NETWORK_TIMEOUT", /timed out/i],
  ["invalid response", new SyntaxError("Unexpected token < in JSON"), "INVALID_RESPONSE", /couldn't read/i],
  ["rate limit", new Error("HTTP 429"), "RATE_LIMITED", /rate limiting/i],
  ["other", new Error("internal boom 0x1234567890abcdef https://example.com/key"), "SWAP_REVIEW_FAILED", /Couldn't prepare this swap/i],
] as const)("maps a %s failure during swap review and logs a safe cause", async (_name, error, code, message) => {
  mockSwap({ allowance: 0n, out: 2_000_000n });
  const h = await boot();
  await h.setup();
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  h.net.estimate = async () => { throw error; };
  const before = h.net.sent.length;
  const result: any = await h.call({ type: "reviewSwap", tokenIn: USDC.address, tokenOut: WQMS.address, amount: "1", slippageBps: 50 });
  expect(result.ok).toBe(false);
  expect(result.code).toBe(code);
  expect(result.error).toMatch(message);
  expect(result.error).toMatch(/Nothing was signed/);
  expect(result.error).not.toContain("internal boom");
  expect(h.net.sent.length).toBe(before);
  const logged = log.mock.calls.map((c) => c.join(" ")).join("\n");
  expect(logged).toContain("reviewSwap");
  expect(logged).not.toContain("0x1234567890abcdef");
  expect(logged).not.toContain("https://example.com");
}, 120_000);

it("records and displays exact amounts for tiny swaps", async () => {
  mockSwap({ allowance: 0n, out: 3n });
  const h = await boot();
  await h.setup();
  const review = await h.ok<any>({ type: "reviewSwap", tokenIn: USDC.address, tokenOut: WQMS.address, amount: "1", slippageBps: 50 });
  const sent = await h.ok<any>({ type: "executeSwap", swapReviewId: review.swapReviewId });
  expect(sent.status).toBe("included");
  const reviewHtml = renderToStaticMarkup(React.createElement(SwapReview, { review, nav: () => undefined, tokenIn: USDC.address, tokenOut: WQMS.address, amount: "1", slippageBps: 50 }));
  expect(reviewHtml).toContain("Estimated receive");
  expect(reviewHtml.split("0.000000000000000003 WQMS").length - 1).toBeGreaterThanOrEqual(2);
  const sentHtml = renderToStaticMarkup(React.createElement(SwapSent, { sent, review, nav: () => undefined }));
  expect(sentHtml).toContain("0.000000000000000003 WQMS");
  const activity = await h.ok<any[]>({ type: "getActivity" });
  const item = activity.find((a) => a.kind === "swap");
  expect(item.method).toBe("Swap 1 USDC → 0.000000000000000003 WQMS");
  expect(item.swapOut).toEqual({ amountRaw: "3", symbol: "WQMS", decimals: 18 });
  const tokens = await h.ok<any[]>({ type: "listTokenBalances" });
  const view = await h.ok<any>({ type: "getAccountView" });
  expect(tokens.length).toBeGreaterThan(0);
  expect(tokens.every((t) => t.accountId === view.id)).toBe(true);
}, 120_000);
