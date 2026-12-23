import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { LogScanError, RpcChainReader, USER_OPERATION_EVENT_TOPIC } from "../src/chain.ts";
import { ENTRYPOINT_V07 } from "../src/constants.ts";
import { nonceForLeaf } from "../src/userop.ts";

const acct = "0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a" as Address;
const senderTopic = "0x" + "0".repeat(24) + acct.slice(2).toLowerCase();
const word = (n: bigint) => n.toString(16).padStart(64, "0");
const quick = { sleep: async () => {}, deadlineMs: 2000, requestTimeoutMs: 2000, baseDelayMs: 1 };

describe("W4-02: RpcChainReader.scanEndpoint detects same-height / deeper reorg via block hash", () => {
  it("throws LogScanError in crossCheckedLandedUserOps when head block hash changes during scan", async () => {
    let logsCalled = 0;
    const fetchFn = async (_u: string, init: { body: string }) => {
      const r = JSON.parse(init.body);
      const ok = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: r.id, result }) });
      if (r.method === "eth_chainId") return ok("0x4c18");
      if (r.method === "eth_getBlockByNumber") {
        // Before eth_getLogs: fork A (hash ...000a at block 100).
        // After eth_getLogs: same-height reorg to fork B (hash ...000b at block 100, latest now 101).
        const hash = logsCalled === 0 ? "0x" + word(0x0an) : "0x" + word(0x0bn);
        const num = r.params[0] === "latest" ? (logsCalled === 0 ? 100n : 101n) : BigInt(r.params[0]);
        return ok({ number: "0x" + num.toString(16), hash });
      }
      if (r.method === "eth_getLogs") {
        logsCalled += 1;
        return ok([{
          address: ENTRYPOINT_V07,
          topics: [USER_OPERATION_EVENT_TOPIC, "0x" + "aa".repeat(32), senderTopic, "0x" + "0".repeat(64)],
          data: "0x" + word(nonceForLeaf(0n, 1)) + word(1n) + word(1n) + word(1n),
          blockNumber: "0x" + (50n).toString(16),
        }]);
      }
      throw new Error("unexpected " + r.method);
    };

    const reader = new RpcChainReader("http://main.invalid", fetchFn as any, ENTRYPOINT_V07, undefined, quick, { expectedChainId: 19480 });
    await expect(reader.crossCheckedLandedUserOps(acct)).rejects.toThrow(LogScanError);
  });
});
