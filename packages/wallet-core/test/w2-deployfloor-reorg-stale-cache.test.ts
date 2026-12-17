import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { LogScanError, RpcChainReader, USER_OPERATION_EVENT_TOPIC } from "../src/chain.ts";
import { ENTRYPOINT_V07 } from "../src/constants.ts";
import { nonceForLeaf } from "../src/userop.ts";

const word = (n: bigint) => n.toString(16).padStart(64, "0");

describe("W2-02: landedUserOps deployFloor cache must not survive reorgs and floor===null must check canonical head", () => {
  const acct = "0x949b06f7a94c495f2b09f2303cd810808e76fc60" as Address;
  const senderTopic = "0x" + "0".repeat(24) + acct.slice(2).toLowerCase();
  const makeLog = (h: Hex, q: number, block: bigint) => ({
    address: ENTRYPOINT_V07,
    topics: [USER_OPERATION_EVENT_TOPIC, h, senderTopic, "0x" + "0".repeat(64)],
    data: "0x" + word(nonceForLeaf(0n, q)) + word(1n) + word(1n) + word(1n),
    blockNumber: "0x" + block.toString(16),
  });

  it("clears stale deployFloor when a reorg moves account deployment to an earlier block", async () => {
    const hA = ("0x" + "aa".repeat(32)) as Hex;
    const hB = ("0x" + "bb".repeat(32)) as Hex;

    // Fork A: deployed at 200_000, head 200_100
    // Fork B: deployed EARLIER at 198_500, head 200_110, diverges from Fork A at block 198_000
    let fork: "A" | "B" = "A";
    const state = () =>
      fork === "A"
        ? { latest: 200_100n, deployBlock: 200_000n, salt: 100n, logs: [makeLog(hA, 0, 200_000n)] }
        : { latest: 200_110n, deployBlock: 198_500n, salt: 200n, logs: [makeLog(hB, 0, 198_500n)] };

    const one = (r: any) => {
      const s = state();
      if (r.method === "eth_getBlockByNumber") {
        const n = r.params[0] === "latest" ? s.latest : BigInt(r.params[0]);
        const hash = "0x" + word(n < 198_000n ? n + 1n : n + s.salt);
        return { jsonrpc: "2.0", id: r.id, result: { number: "0x" + n.toString(16), hash } };
      }
      if (r.method === "eth_getCode") {
        const b = r.params[1] === "latest" ? s.latest : BigInt(r.params[1]);
        return { jsonrpc: "2.0", id: r.id, result: b >= s.deployBlock ? "0x60806040" : "0x" };
      }
      if (r.method === "eth_getLogs") {
        const f = r.params[0], from = BigInt(f.fromBlock), to = BigInt(f.toBlock);
        return { jsonrpc: "2.0", id: r.id, result: s.logs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to) };
      }
      throw new Error("unexpected " + r.method);
    };

    const fetchFn = async (_u: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => (Array.isArray(body) ? body.map(one) : one(body)) };
    };

    const reader = new RpcChainReader("http://rpc.invalid", fetchFn as any);

    // 1. Scan on Fork A (caches deployFloor near 200_000)
    const gotA = await reader.landedUserOps(acct);
    expect(gotA.map((l) => l.userOpHash)).toEqual([hA]);

    // 2. Reorg to Fork B where deployment happened earlier at 198_500
    fork = "B";
    const gotB = await reader.landedUserOps(acct);
    expect(gotB.map((l) => l.userOpHash)).toEqual([hB]);
  });

  it("clears stale deployFloor when a reorg happens mid-scan and caller retries", async () => {
    const hB = ("0x" + "cc".repeat(32)) as Hex;
    let fork: "A" | "B" = "A";
    let logsCalled = 0;

    const one = (r: any) => {
      const latest = fork === "A" ? 200_100n : 200_100n;
      const deployBlock = fork === "A" ? 200_000n : 198_500n;
      const salt = fork === "A" ? 100n : 200n;
      if (r.method === "eth_getBlockByNumber") {
        const n = r.params[0] === "latest" ? latest : BigInt(r.params[0]);
        return { jsonrpc: "2.0", id: r.id, result: { number: "0x" + n.toString(16), hash: "0x" + word(n + salt) } };
      }
      if (r.method === "eth_getCode") {
        const b = r.params[1] === "latest" ? latest : BigInt(r.params[1]);
        return { jsonrpc: "2.0", id: r.id, result: b >= deployBlock ? "0x60806040" : "0x" };
      }
      if (r.method === "eth_getLogs") {
        logsCalled++;
        if (logsCalled === 1) fork = "B"; // Reorg happens during the first log scan!
        const f = r.params[0], from = BigInt(f.fromBlock), to = BigInt(f.toBlock);
        const logB = makeLog(hB, 0, 198_500n);
        return { jsonrpc: "2.0", id: r.id, result: fork === "B" && 198_500n >= from && 198_500n <= to ? [logB] : [] };
      }
      throw new Error("unexpected " + r.method);
    };

    const fetchFn = async (_u: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => (Array.isArray(body) ? body.map(one) : one(body)) };
    };

    const reader = new RpcChainReader("http://rpc.invalid", fetchFn as any);
    await expect(reader.landedUserOps(acct)).rejects.toBeInstanceOf(LogScanError);

    // Retry on canonical Fork B must not skip block 198_500
    const gotB = await reader.landedUserOps(acct);
    expect(gotB.map((l) => l.userOpHash)).toEqual([hB]);
  });

  it("verifies head is still canonical before caching empty logs when findDeployFloor returns null", async () => {
    let blockCalls = 0;
    const latest = 200_100n;
    const one = (r: any) => {
      if (r.method === "eth_getBlockByNumber") {
        blockCalls++;
        const n = r.params[0] === "latest" ? latest : BigInt(r.params[0]);
        // First call returns Fork A hash (100); after getCode, chain has reorged to Fork B hash (200)
        const salt = blockCalls === 1 ? 100n : 200n;
        return { jsonrpc: "2.0", id: r.id, result: { number: "0x" + n.toString(16), hash: "0x" + word(n + salt) } };
      }
      if (r.method === "eth_getCode") {
        return { jsonrpc: "2.0", id: r.id, result: "0x" };
      }
      throw new Error("unexpected " + r.method);
    };
    const fetchFn = async (_u: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => (Array.isArray(body) ? body.map(one) : one(body)) };
    };
    const reader = new RpcChainReader("http://rpc.invalid", fetchFn as any);
    await expect(reader.landedUserOps(acct)).rejects.toBeInstanceOf(LogScanError);
  });
});
