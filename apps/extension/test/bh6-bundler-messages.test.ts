// BH-6 I1: bundler failures while preparing a send get accurate messages, through the real RpcBundlerClient ->
// FailoverBundler (as the extension wires it) -> describeCoreError.
import { describe, expect, it } from "vitest";
import { RpcBundlerClient, FailoverBundler, CoreError } from "@qms-pq/wallet-core";
import { describeCoreError } from "../src/shared/coreErrors";

const OLD = "The bundler couldn't process the transaction. Make sure it's running, then try again.";
const op: any = { sender: "0x2e664242BFcA7e86D9eC566d66b5240480e5b22D", nonce: 1n << 64n, callData: "0xb61d27f6", callGasLimit: 200_000n, verificationGasLimit: 320_000n, preVerificationGas: 100_000n, maxFeePerGas: 100_000_000n, maxPriorityFeePerGas: 100_000_000n, signature: "0x" };
const resp = (status: number, body: unknown, json = true) => ({ ok: status >= 200 && status < 300, status, json: async () => { if (!json) throw new SyntaxError("Unexpected token <"); return body; } });
const PRICE_OK = resp(200, { jsonrpc: "2.0", id: 1, result: { standard: { maxFeePerGas: "0x5f5e100", maxPriorityFeePerGas: "0x5f5e0f8" } } });

function bundler(est: () => unknown, retry: Record<string, number> = {}) {
  const fetchFn = async (_u: string, init: { body: string }) => (JSON.parse(init.body).method === "pimlico_getUserOperationGasPrice" ? PRICE_OK : est());
  return new FailoverBundler([new RpcBundlerClient("http://127.0.0.1:4337", fetchFn as any, undefined, retry)]);
}
async function uiFor(b: FailoverBundler) {
  try { await b.estimate(op); return { code: "OK", message: "" }; }
  catch (e) {
    if (e instanceof CoreError) return describeCoreError(e.code, e.message);
    return { code: "INTERNAL", message: "Something went wrong. Please try again." };
  }
}

describe("BH-6 I1: bundler estimate messages", () => {
  it("HTTP 500 from the estimate (Alto could not parse the simulation result) says the bundler is reachable and nothing was signed", async () => {
    const ui = await uiFor(bundler(() => resp(500, { jsonrpc: "2.0", id: 1, error: { message: "Unknown error, could not parse simulate validation result." } })));
    expect(ui.code).toBe("BUNDLER_ESTIMATE_FAILED");
    expect(ui.message).not.toBe(OLD);
    expect(ui.message).toMatch(/reachable but couldn't estimate/);
    expect(ui.message).toMatch(/Nothing was signed/);
  });
  it("HTTP 502 with a non-JSON body gets the same server-error message", async () => {
    const ui = await uiFor(bundler(() => resp(502, undefined, false)));
    expect(ui.message).toMatch(/server error/);
    expect(ui.message).not.toMatch(/Make sure it's running/);
  });
  it("a JSON-RPC error reply to the estimate says it may mean the transaction would fail", async () => {
    const ui = await uiFor(bundler(() => resp(200, { jsonrpc: "2.0", id: 1, error: { message: "execution reverted", code: -32500 } })));
    expect(ui.code).toBe("BUNDLER_ESTIMATE_FAILED");
    expect(ui.message).toMatch(/would fail/);
    expect(ui.message).not.toMatch(/Make sure it's running/);
  });
  it("connection failure (fetch throws) is reported as the bundler being unreachable", async () => {
    const ui = await uiFor(bundler(() => { throw new TypeError("fetch failed"); }));
    expect(ui).toEqual({ code: "BUNDLER", message: "Couldn't reach the bundler. Make sure it's running, then try again." });
  });
  it("control: an estimate timeout keeps the existing text", async () => {
    const ui = await uiFor(bundler(() => new Promise(() => {}), { requestTimeoutMs: 20, deadlineMs: 30 }));
    expect(ui.message).toBe(OLD);
  });
});
