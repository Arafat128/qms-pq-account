// A used-leaf proof is accepted from one RPC only when no fallback is configured. With a fallback, both RPCs must
// show the same EntryPoint event, or the proof is empty and a large jump stays unproven.
import { describe, expect, it } from "vitest";
import { encodeFunctionResult, type Address } from "viem";
import { ENTRYPOINT_V07, RpcChainReader, USER_OPERATION_EVENT_TOPIC } from "../src/chain.ts";
import { ENTRYPOINT_ABI, nonceForLeaf } from "../src/userop.ts";

const acct = "0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a" as Address;
const senderTopic = "0x" + "0".repeat(24) + acct.slice(2).toLowerCase();
const word = (n: bigint) => n.toString(16).padStart(64, "0");
const H = (b: string) => b.repeat(32);
const event = (hash: string, leaf: number) => ({
  address: ENTRYPOINT_V07,
  topics: [USER_OPERATION_EVENT_TOPIC, "0x" + hash, senderTopic, "0x" + "0".repeat(64)],
  data: "0x" + word(nonceForLeaf(0n, leaf)) + word(1n) + word(1n) + word(1n),
  blockNumber: "0xa",
});

function endpoint(logs: ReturnType<typeof event>[], usedLeaves: number[]) {
  const reply = (r: any) => {
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: r.id, result });
    if (r.method === "eth_chainId") return ok("0x4c18");
    if (r.method === "eth_getBlockByNumber") return ok({ number: "0x14", hash: "0x" + word(21n) });
    if (r.method === "eth_getLogs") return ok(logs);
    if (r.method === "eth_call") {
      const data = String(r.params[0].data);
      const leaf = Number(BigInt("0x" + data.slice(-64)) & 0xffffffffn);
      const nonce = nonceForLeaf(0n, leaf) | (usedLeaves.includes(leaf) ? 1n : 0n);
      return ok(encodeFunctionResult({ abi: ENTRYPOINT_ABI, functionName: "getNonce", result: nonce }));
    }
    throw new Error("unexpected " + r.method);
  };
  return async (_u: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    const result = Array.isArray(body) ? body.map(reply) : reply(body);
    return { ok: true, status: 200, json: async () => result };
  };
}

const quick = { sleep: async () => {}, deadlineMs: 1000, requestTimeoutMs: 1000, baseDelayMs: 1 };

describe("used-leaf proof with a fallback RPC", () => {
  it("keeps the single-RPC proof when no fallback is configured", async () => {
    const main = endpoint([event(H("aa"), 3)], [3]);
    const c = new RpcChainReader("http://main.invalid", main as any, undefined, undefined, quick, { expectedChainId: 19480 });
    expect(await c.leafUseEvidence(acct, 0n, [3])).toEqual(["0x" + H("aa")]);
  });

  it("proves a leaf only when the fallback shows the same event", async () => {
    const main = endpoint([event(H("aa"), 3)], [3]);
    const same = endpoint([event(H("aa"), 3)], [3]);
    const other = endpoint([event(H("bb"), 3)], [3]);
    const route = (fb: typeof main) => async (u: string, init: { body: string }) => (u.includes("fb") ? fb : main)(u, init);
    const agreed = new RpcChainReader("http://main.invalid", route(same) as any, undefined, undefined, quick, { fallbackUrls: ["http://fb.invalid"], expectedChainId: 19480 });
    expect(await agreed.leafUseEvidence(acct, 0n, [3])).toEqual(["0x" + H("aa")]);
    const disagreed = new RpcChainReader("http://main.invalid", route(other) as any, undefined, undefined, quick, { fallbackUrls: ["http://fb.invalid"], expectedChainId: 19480 });
    expect(await disagreed.leafUseEvidence(acct, 0n, [3])).toEqual([null]);
  });

  it("proves nothing when the configured fallback cannot be reached", async () => {
    const main = endpoint([event(H("aa"), 3)], [3]);
    const route = async (u: string, init: { body: string }) => {
      if (u.includes("fb")) throw new TypeError("fetch failed");
      return main(u, init);
    };
    const c = new RpcChainReader("http://main.invalid", route as any, undefined, undefined, quick, { fallbackUrls: ["http://fb.invalid"], expectedChainId: 19480 });
    expect(await c.leafUseEvidence(acct, 0n, [3])).toEqual([null]);
  });
});
