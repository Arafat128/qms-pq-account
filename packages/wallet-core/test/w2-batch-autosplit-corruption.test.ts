import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { encodeFunctionResult } from "viem";
import { JsonRpc, RpcChainReader, USER_OPERATION_EVENT_TOPIC } from "../src/chain.ts";
import { ENTRYPOINT_ABI } from "../src/userop.ts";
import { ENTRYPOINT_V07 } from "../src/constants.ts";
import { nonceForLeaf } from "../src/userop.ts";

const word = (n: bigint) => n.toString(16).padStart(64, "0");

describe("W2-01: JsonRpc.batchOnce recursive auto-split must not duplicate or shift results", () => {
  it("preserves exact length and order when maxBatch shrinks across multiple recursive halvings", async () => {
    const MAX_BATCH = 20;
    const fetchFn = async (_u: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      if (Array.isArray(body)) {
        if (body.length > MAX_BATCH) {
          return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "batch size too large" } }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => body.map((r: any) => ({ jsonrpc: "2.0", id: r.id, result: r.params[0] })),
        };
      }
      return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: body.id, result: body.params[0] }) };
    };

    const rpc = new JsonRpc("http://rpc.invalid", fetchFn as any, "CHAIN", { batchSize: 100 });
    const calls = Array.from({ length: 100 }, (_, i) => ({ method: "test_echo", params: [i] }));
    const res = await rpc.batch<number>(calls);
    expect(res.length).toBe(100);
    expect(res).toEqual(Array.from({ length: 100 }, (_, i) => i));
  });

  it("leafUsage succeeds and returns exact leaf bits on an RPC with batch limit <= 20 (no numeric hint)", async () => {
    const MAX_BATCH = 20;
    const acct = "0x949b06f7a94c495f2b09f2303cd810808e76fc60" as Address;
    const usedSet = new Set([5, 42, 73, 99]);

    const handleOne = (r: any) => {
      const data: string = r.params[0].data;
      // getNonce(address,uint192): selector (10) + address (64) + key (64)
      const key = BigInt("0x" + data.slice(10 + 64, 10 + 128));
      const leaf = Number(key & 0xffffffffn);
      const seq = usedSet.has(leaf) ? 1n : 0n;
      const nonce = (key << 64n) | seq;
      const encoded = encodeFunctionResult({ abi: ENTRYPOINT_ABI, functionName: "getNonce", result: nonce });
      return { jsonrpc: "2.0", id: r.id, result: encoded };
    };

    const fetchFn = async (_u: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      if (Array.isArray(body)) {
        if (body.length > MAX_BATCH) {
          return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "batch too big" } }) };
        }
        return { ok: true, status: 200, json: async () => body.map(handleOne) };
      }
      return { ok: true, status: 200, json: async () => handleOne(body) };
    };

    const reader = new RpcChainReader("http://rpc.invalid", fetchFn as any);
    const leaves = Array.from({ length: 100 }, (_, i) => i);
    const got = await reader.leafUsage(acct, 0n, leaves);
    expect(got.length).toBe(100);
    expect(got).toEqual(leaves.map((q) => usedSet.has(q)));
  });

  it("findDeployFloor does not overestimate deploy block when eth_getCode batch splits recursively", async () => {
    const MAX_BATCH = 3;
    const acct = "0x949b06f7a94c495f2b09f2303cd810808e76fc60" as Address;
    const senderTopic = "0x" + "0".repeat(24) + acct.slice(2).toLowerCase();
    const latest = 160_000n;
    const deployBlock = 50_000n;
    const h1 = ("0x" + "aa".repeat(32)) as Hex;
    const log = {
      address: ENTRYPOINT_V07,
      topics: [USER_OPERATION_EVENT_TOPIC, h1, senderTopic, "0x" + "0".repeat(64)],
      data: "0x" + word(nonceForLeaf(0n, 0)) + word(1n) + word(1n) + word(1n),
      blockNumber: "0x" + deployBlock.toString(16),
    };

    const one = (r: any) => {
      if (r.method === "eth_getBlockByNumber") {
        const n = r.params[0] === "latest" ? latest : BigInt(r.params[0]);
        return { jsonrpc: "2.0", id: r.id, result: { number: "0x" + n.toString(16), hash: "0x" + word(n + 1n) } };
      }
      if (r.method === "eth_getCode") {
        const b = r.params[1] === "latest" ? latest : BigInt(r.params[1]);
        return { jsonrpc: "2.0", id: r.id, result: b >= deployBlock ? "0x60806040" : "0x" };
      }
      if (r.method === "eth_getLogs") {
        const f = r.params[0], from = BigInt(f.fromBlock), to = BigInt(f.toBlock);
        return { jsonrpc: "2.0", id: r.id, result: deployBlock >= from && deployBlock <= to ? [log] : [] };
      }
      throw new Error("unexpected " + r.method);
    };

    const fetchFn = async (_u: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      if (Array.isArray(body)) {
        if (body.length > MAX_BATCH) {
          return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "batch too large" } }) };
        }
        return { ok: true, status: 200, json: async () => body.map(one) };
      }
      return { ok: true, status: 200, json: async () => one(body) };
    };

    const reader = new RpcChainReader("http://rpc.invalid", fetchFn as any);
    const got = await reader.landedUserOps(acct);
    expect(got.map((l) => l.userOpHash)).toEqual([h1]);
  });
});
