import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collectStats } from "./stats.mjs";

function hexBlock(n) {
  return `0x${n.toString(16)}`;
}

describe("collectStats", () => {
  it("counts factory accounts and matching UserOperations from RPC logs", async () => {
    const account = "0x0d54bcfd9f6e6871c88368a1eca64aac93617d8e";
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      const calls = Array.isArray(body) ? body : [body];
      const results = calls.map((call) => {
        if (call.method === "eth_chainId") return { jsonrpc: "2.0", id: call.id, result: "0x4c18" };
        if (call.method === "eth_blockNumber") return { jsonrpc: "2.0", id: call.id, result: hexBlock(140458) };
        if (call.method === "eth_getLogs") {
          const filter = call.params[0];
          if (filter.address.toLowerCase().startsWith("0xc0e3")) {
            return {
              jsonrpc: "2.0",
              id: call.id,
              result: [{ topics: ["0x0", `0x${"0".repeat(24)}${account.slice(2)}`] }],
            };
          }
          return {
            jsonrpc: "2.0",
            id: call.id,
            result: [
              {
                topics: ["0x0", "0x0", `0x${"0".repeat(24)}${account.slice(2)}`],
                data: `0x${"0".repeat(64)}${"0".repeat(63)}1${"0".repeat(128)}`,
              },
            ],
          };
        }
        return { jsonrpc: "2.0", id: call.id, error: { message: "unexpected" } };
      });
      if (String(url).includes("bundler")) {
        return { ok: true, json: async () => ({ result: "0x4c18" }) };
      }
      return { ok: true, json: async () => (Array.isArray(body) ? results : results[0]) };
    };

    const stats = await collectStats(fetchImpl);
    assert.equal(stats.live, true);
    assert.equal(stats.chainId, 19480);
    assert.equal(stats.pqAccounts, 1);
    assert.equal(stats.pqUserOps, 1);
    assert.equal(stats.pqUserOpsSucceeded, 1);
    assert.equal(stats.bundlerOnline, true);
  });

  it("times out a stuck RPC call", async () => {
    const { collectStats } = await import("./stats.mjs");
    const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
    const started = Date.now();
    await assert.rejects(() => collectStats(fetchImpl));
    assert.ok(Date.now() - started < 15_000, "stuck RPC should abort");
  });

  it("pauses after a failed refresh instead of calling the RPC again", async () => {
    const { getStats, resetStatsCache } = await import("./stats.mjs");
    resetStatsCache();
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      throw new Error("offline");
    };
    await assert.rejects(() => getStats(fetchImpl));
    const afterFirst = calls;
    await assert.rejects(() => getStats(fetchImpl));
    assert.equal(calls, afterFirst);
    resetStatsCache();
  });
});
