import { afterEach, expect, it, vi } from "vitest";
import { decodeFunctionData } from "../../../packages/wallet-core/node_modules/viem/_esm/index.js";
import { ACCOUNT_ABI } from "../../../packages/wallet-core/src/userop.ts";
import { boot } from "./harness";
import { DEFAULT_TOKENS } from "../src/shared/tokens";
import { SwapSent } from "../src/ui/popup/screens/Swap";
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

it("SW-01 refuses a swap whose minimum received rounds down to zero", async () => {
  mockSwap({ allowance: 5_000_000n, out: 1n });
  const h = await boot();
  await h.setup();
  const before = h.net.sent.length;
  const review = await h.call<any>({ type: "reviewSwap", tokenIn: USDC.address, tokenOut: WQMS.address, amount: "0.000001", slippageBps: 100 });
  expect(review.ok).toBe(false);
  expect(review.code).toBe("ZERO_MIN_OUT");
  expect(h.net.sent.length).toBe(before);
}, 120_000);

it("SW-02 says the approval landed when the swap step fails afterwards", async () => {
  mockSwap({ allowance: 0n, out: 2_000_000n });
  const h = await boot();
  await h.setup();
  const review = await h.ok<any>({ type: "reviewSwap", tokenIn: USDC.address, tokenOut: WQMS.address, amount: "1", slippageBps: 50 });
  const before = h.net.sent.length;
  const { CoreError } = await import("@qms-pq/wallet-core");
  const origEstimate = h.net.estimate.bind(h.net);
  h.net.estimate = async (op: any) => {
    if (selector(op) === "0x38ed1739") throw new CoreError("BUNDLER", "eth_estimateUserOperationGas: execution reverted");
    return origEstimate(op);
  };
  const sent = await h.call<any>({ type: "executeSwap", swapReviewId: review.swapReviewId });
  expect(h.net.sent.slice(before).map(selector)).toEqual(["0x095ea7b3"]);
  expect(sent.ok).toBe(false);
  expect(sent.code).toBe("SWAP_INCOMPLETE");
  expect(sent.error).toMatch(/approval was confirmed/i);
  expect(sent.error).toMatch(/allow/i);
  expect(sent.error).not.toMatch(/Nothing was signed/);
}, 120_000);

it("SW-03 pending approval is not described as failed", async () => {
  mockSwap({ allowance: 0n, out: 2_000_000n });
  const h = await boot();
  await h.setup();
  const review = await h.ok<any>({ type: "reviewSwap", tokenIn: USDC.address, tokenOut: WQMS.address, amount: "1", slippageBps: 50 });
  h.net.dropNext = 1;
  const sent = await h.ok<any>({ type: "executeSwap", swapReviewId: review.swapReviewId });
  expect(sent.status).toBe("pending");
  expect(sent.step1Failed).toBe(true);
  const html = renderToStaticMarkup(React.createElement(SwapSent, {
    sent,
    review,
    nav: () => undefined,
  }));
  expect(html).toMatch(/may still land/i);
  expect(html).not.toMatch(/approval did not confirm/i);
}, 120_000);
