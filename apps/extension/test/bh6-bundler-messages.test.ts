// BH-6 I1 + public bundler: bundler failures while preparing a send get accurate, public-friendly messages,
// through the real RpcBundlerClient -> FailoverBundler -> describeCoreError.
import { describe, expect, it } from "vitest";
import { RpcBundlerClient, FailoverBundler, CoreError } from "@qms-pq/wallet-core";
import { describeCoreError } from "../src/shared/coreErrors";

const GENERIC = "The bundler couldn't process the transaction. Try again in a moment.";
const op: any = { sender: "0x2e664242BFcA7e86D9eC566d66b5240480e5b22D", nonce: 1n << 64n, callData: "0xb61d27f6", callGasLimit: 200_000n, verificationGasLimit: 320_000n, preVerificationGas: 100_000n, maxFeePerGas: 100_000_000n, maxPriorityFeePerGas: 100_000_000n, signature: "0x" };
const resp = (status: number, body: unknown, json = true) => ({ ok: status >= 200 && status < 300, status, json: async () => { if (!json) throw new SyntaxError("Unexpected token <"); return body; } });
const PRICE_OK = resp(200, { jsonrpc: "2.0", id: 1, result: { standard: { maxFeePerGas: "0x5f5e100", maxPriorityFeePerGas: "0x5f5e0f8" } } });

function bundler(est: () => unknown, retry: Record<string, number> = {}) {
  const fetchFn = async (_u: string, init: { body: string }) => (JSON.parse(init.body).method === "pimlico_getUserOperationGasPrice" ? PRICE_OK : est());
  return new FailoverBundler([new RpcBundlerClient("https://qms-pq-bundler.onrender.com", fetchFn as any, undefined, retry)]);
}
async function uiFor(b: FailoverBundler) {
  try { await b.estimate(op); return { code: "OK", message: "" }; }
  catch (e) {
    if (e instanceof CoreError) return describeCoreError(e.code, e.message);
    return { code: "INTERNAL", message: "Something went wrong. Please try again." };
  }
}

describe("BH-6 I1 + public bundler messages", () => {
  it("HTTP 500 from the estimate says nothing was signed without claiming it is temporary or asking to run a local bundler", async () => {
    const ui = await uiFor(bundler(() => resp(500, { jsonrpc: "2.0", id: 1, error: { message: "Unknown error, could not parse simulate validation result." } })));
    expect(ui.code).toBe("BUNDLER_ESTIMATE_FAILED");
    expect(ui.message).toMatch(/couldn't estimate this transaction/);
    expect(ui.message).toMatch(/Nothing was signed/);
    expect(ui.message).not.toMatch(/Make sure it's running|often temporary/);
  });
  it("HTTP 502/503/504 (Free-plan cold start) says the bundler is waking up and nothing was signed", async () => {
    for (const status of [502, 503, 504]) {
      const ui = await uiFor(bundler(() => resp(status, undefined, false)));
      expect(ui.code).toBe("BUNDLER_ESTIMATE_FAILED");
      expect(ui.message).toMatch(/waking up/i);
      expect(ui.message).toMatch(/Nothing was signed/);
      expect(ui.message).not.toMatch(/Make sure it's running/);
    }
  });
  it("HTTP 429 rate-limit during estimate reports RATE_LIMITED and nothing was signed", async () => {
    const ui = await uiFor(bundler(() => resp(429, undefined, false), { baseDelayMs: 500, deadlineMs: 100, requestTimeoutMs: 100 }));
    expect(ui.code).toBe("RATE_LIMITED");
    expect(ui.message).toMatch(/rate limiting/i);
    expect(ui.message).toMatch(/Nothing was signed/);
  });
  it("a JSON-RPC error reply to the estimate says it may mean the transaction would fail", async () => {
    const ui = await uiFor(bundler(() => resp(200, { jsonrpc: "2.0", id: 1, error: { message: "execution reverted", code: -32500 } })));
    expect(ui.code).toBe("BUNDLER_ESTIMATE_FAILED");
    expect(ui.message).toMatch(/would fail/);
    expect(ui.message).not.toMatch(/Make sure it's running/);
  });
  it("connection failure (fetch throws) shows public-friendly unreachable wording", async () => {
    const ui = await uiFor(bundler(() => { throw new TypeError("fetch failed"); }));
    expect(ui).toEqual({ code: "BUNDLER", message: "Couldn't reach the bundler service. Check your internet connection or try again in a moment." });
    expect(ui.message).not.toMatch(/Make sure it's running/);
  });
  it("control: an estimate timeout uses the generic bundler message without local-only wording", async () => {
    const ui = await uiFor(bundler(() => new Promise(() => {}), { requestTimeoutMs: 20, deadlineMs: 30 }));
    expect(ui.message).toBe(GENERIC);
    expect(ui.message).not.toMatch(/Make sure it's running/);
  });
});
