import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { RpcChainReader, USER_OPERATION_EVENT_TOPIC } from "../src/chain.ts";
import { ENTRYPOINT_V07 } from "../src/constants.ts";
import { nonceForLeaf } from "../src/userop.ts";
const word = (n: bigint) => n.toString(16).padStart(64, "0");
const acct = "0x949b06f7a94c495f2b09f2303cd810808e76fc60" as Address;
const senderTopic = "0x" + "0".repeat(24) + acct.slice(2).toLowerCase();
const makeLog = (h: Hex, q: number, block: bigint) => ({ address: ENTRYPOINT_V07, topics: [USER_OPERATION_EVENT_TOPIC, h, senderTopic, "0x" + "0".repeat(64)], data: "0x" + word(nonceForLeaf(0n, q)) + word(1n) + word(1n) + word(1n), blockNumber: "0x" + block.toString(16) });

describe("VERIFY: deployFloor cached by a failed scan survives a later reorg", () => {
  it("log scan fails transiently (no cache), then reorg moves deployment earlier", async () => {
    const hA = ("0x" + "aa".repeat(32)) as Hex, hB = ("0x" + "bb".repeat(32)) as Hex;
    let fork: "A" | "B" = "A"; let failLogs = false;
    const state = () => fork === "A" ? { latest: 200_100n, deployBlock: 200_000n, salt: 100n, logs: [makeLog(hA, 0, 200_000n)] } : { latest: 200_110n, deployBlock: 198_500n, salt: 200n, logs: [makeLog(hB, 0, 198_500n)] };
    const one = (r: any) => {
      const s = state();
      if (r.method === "eth_getBlockByNumber") { const n = r.params[0] === "latest" ? s.latest : BigInt(r.params[0]); return { jsonrpc: "2.0", id: r.id, result: { number: "0x" + n.toString(16), hash: "0x" + word(n < 198_000n ? n + 1n : n + s.salt) } }; }
      if (r.method === "eth_getCode") { const b = r.params[1] === "latest" ? s.latest : BigInt(r.params[1]); return { jsonrpc: "2.0", id: r.id, result: b >= s.deployBlock ? "0x60806040" : "0x" }; }
      if (r.method === "eth_getLogs") { if (failLogs) return { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: "internal error" } }; const f = r.params[0], from = BigInt(f.fromBlock), to = BigInt(f.toBlock); return { jsonrpc: "2.0", id: r.id, result: s.logs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to) }; }
      if (r.method === "eth_chainId") return { jsonrpc: "2.0", id: r.id, result: "0x1" };
      throw new Error("unexpected " + r.method);
    };
    const fetchFn = async (_u: string, init: { body: string }) => { const body = JSON.parse(init.body); return { ok: true, status: 200, json: async () => (Array.isArray(body) ? body.map(one) : one(body)) }; };
    const reader = new RpcChainReader("http://rpc.invalid", fetchFn as any);
    failLogs = true;
    await reader.landedUserOps(acct).catch((e) => console.log("first err", String(e).slice(0, 80)));
    failLogs = false;
    fork = "B";
    await reader.landedUserOps(acct).catch((e) => console.log("scan err", String(e).slice(0, 120)));
    failLogs = false;
    const fresh = new RpcChainReader("http://rpc.invalid", fetchFn as any);
    console.log("fresh", (await fresh.landedUserOps(acct)).map((l) => l.userOpHash));
    const got = await reader.landedUserOps(acct);
    console.log("after", got.map((l) => l.userOpHash));
    expect(got.map((l) => l.userOpHash)).toEqual([hB]);
  }, 120_000);
});
