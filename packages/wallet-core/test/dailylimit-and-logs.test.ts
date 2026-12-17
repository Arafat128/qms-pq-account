import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { RpcChainReader, USER_OPERATION_EVENT_TOPIC } from "../src/chain.ts";
import { ENTRYPOINT_V07 } from "../src/constants.ts";
import { MemoryStorage } from "../src/storage.ts";
import { nonceForLeaf } from "../src/userop.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };
const word = (n: bigint) => n.toString(16).padStart(64, "0");

describe("fast landedUserOps on 100-block free-plan RPCs", () => {
  const acct = "0x949b06f7a94c495f2b09f2303cd810808e76fc60" as Address;
  const senderTopic = "0x" + "0".repeat(24) + acct.slice(2).toLowerCase();
  const makeLog = (h: string, q: number, block: bigint) => ({
    address: ENTRYPOINT_V07,
    topics: [USER_OPERATION_EVENT_TOPIC, h, senderTopic, "0x" + "0".repeat(64)],
    data: "0x" + word(nonceForLeaf(0n, q)) + word(1n) + word(1n) + word(1n),
    blockNumber: "0x" + block.toString(16),
  });

  function mockFreeRpc(opts: { latest: bigint; deployBlock: bigint | null; maxRange: bigint; logs: any[]; supportGetCode?: boolean }) {
    const logSpans: bigint[] = [];
    let refused = 0;
    const one = (r: any) => {
      if (r.method === "eth_getBlockByNumber") {
        const n = r.params[0] === "latest" ? opts.latest : BigInt(r.params[0]);
        return { jsonrpc: "2.0", id: r.id, result: { number: "0x" + n.toString(16), hash: "0x" + word(n + 11n) } };
      }
      if (r.method === "eth_getCode") {
        if (opts.supportGetCode === false) return { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: "missing trie node" } };
        const b = r.params[1] === "latest" ? opts.latest : BigInt(r.params[1]);
        const deployed = opts.deployBlock !== null && b >= opts.deployBlock;
        return { jsonrpc: "2.0", id: r.id, result: deployed ? "0x60806040" : "0x" };
      }
      if (r.method === "eth_getLogs") {
        const f = r.params[0], from = BigInt(f.fromBlock), to = BigInt(f.toBlock);
        const span = to - from + 1n;
        logSpans.push(span);
        if (span > opts.maxRange) {
          refused++;
          return { jsonrpc: "2.0", id: r.id, error: { code: 35, message: "ranges over " + opts.maxRange + " blocks are not supported on free plan" } };
        }
        return { jsonrpc: "2.0", id: r.id, result: opts.logs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to) };
      }
      throw new Error("unexpected " + r.method);
    };
    const fetchFn = async (_u: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      const res = Array.isArray(body) ? body.map(one) : one(body);
      return { ok: true, status: 200, json: async () => res };
    };
    return { c: new RpcChainReader("http://rpc.invalid", fetchFn as any), logSpans, refused: () => refused };
  }

  it("parses the 100-block limit, never doubles past it, and skips pre-deploy history via eth_getCode", async () => {
    const h1 = "0x" + "aa".repeat(32), h2 = "0x" + "bb".repeat(32);
    const { c, logSpans, refused } = mockFreeRpc({
      latest: 152_400n, deployBlock: 151_950n, maxRange: 100n,
      logs: [makeLog(h1, 0, 151_950n), makeLog(h2, 1, 152_380n)],
    });
    const got = await c.landedUserOps(acct);
    expect(got.map((x) => x.userOpHash)).toEqual([h1, h2]);
    // Only 1 initial refusal (50000 -> parsed 100), then <= 6 chunks of 100 blocks; never doubled back to 200!
    expect(refused()).toBe(1);
    expect(logSpans.length).toBeLessThanOrEqual(8);
    expect(logSpans.slice(1).every((s) => s <= 100n)).toBe(true);
  });

  it("returns [] immediately when eth_getCode proves the account is undeployed", async () => {
    const { c, logSpans } = mockFreeRpc({ latest: 152_400n, deployBlock: null, maxRange: 100n, logs: [] });
    expect(await c.landedUserOps(acct)).toEqual([]);
    expect(logSpans).toEqual([]);
  });

  it("falls back to block 0 when historical eth_getCode is unavailable (pruned node)", async () => {
    const h1 = "0x" + "cc".repeat(32);
    const { c, refused } = mockFreeRpc({ latest: 1_250n, deployBlock: 500n, maxRange: 100n, logs: [makeLog(h1, 0, 500n)], supportGetCode: false });
    const got = await c.landedUserOps(acct);
    expect(got.map((x) => x.userOpHash)).toEqual([h1]);
    expect(refused()).toBe(1);
  });
});

describe("editing on-chain daily limit (setDailyLimit / cancelDailyLimitIncrease)", () => {
  it("refuses undeployed accounts, lowers immediately, raises with 48h delay, and cancels", async () => {
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    await w.createVault(PASS);
    const a = await w.createAccount("Main", { dailyLimitWei: 10n ** 18n });
    expect(await code(w.setDailyLimit(a.id, 5n * 10n ** 17n))).toBe("INVALID_INPUT");

    // Deploy with first send
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });

    // Lowering takes effect immediately
    await w.setDailyLimit(a.id, 5n * 10n ** 17n);
    let st = await w.getAccountStatus(a.id);
    expect(st.dailyLimitWei).toBe(5n * 10n ** 17n);
    expect(st.pendingDailyLimit).toBeNull();

    // Raising schedules a 48h pending increase
    await w.setDailyLimit(a.id, 2n * 10n ** 18n);
    st = await w.getAccountStatus(a.id);
    expect(st.dailyLimitWei).toBe(5n * 10n ** 17n);
    expect(st.pendingDailyLimit?.valueWei).toBe(2n * 10n ** 18n);
    expect(st.pendingDailyLimit!.executeAfter).toBe(net.now + 172_800);

    // Cancelling clears the pending increase
    await w.cancelDailyLimitIncrease(a.id);
    st = await w.getAccountStatus(a.id);
    expect(st.dailyLimitWei).toBe(5n * 10n ** 17n);
    expect(st.pendingDailyLimit).toBeNull();

    // Raising again and waiting 48h activates the new limit
    await w.setDailyLimit(a.id, 3n * 10n ** 18n);
    net.now += 172_800;
    st = await w.getAccountStatus(a.id);
    expect(st.dailyLimitWei).toBe(3n * 10n ** 18n);
    expect(st.pendingDailyLimit).toBeNull();
  }, 120_000);
});
