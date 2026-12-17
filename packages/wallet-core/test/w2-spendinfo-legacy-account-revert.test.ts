import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { encodeFunctionData, encodeFunctionResult } from "viem";
import { RpcChainReader } from "../src/chain.ts";
import { ACCOUNT_ABI } from "../src/userop.ts";

describe("W2-03: RpcChainReader.spendInfo falls back gracefully on older accounts without pendingDailyLimit", () => {
  it("returns dailyLimit and remainingToday when pendingDailyLimit() reverts", async () => {
    const acct = "0x949b06f7a94c495f2b09f2303cd810808e76fc60" as Address;
    const selDaily = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "dailyLimit" }).toLowerCase();
    const selRem = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "remainingToday" }).toLowerCase();
    const selPending = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "pendingDailyLimit" }).toLowerCase();

    const one = (r: any) => {
      const d = String(r.params[0].data).toLowerCase();
      if (d === selDaily) return { jsonrpc: "2.0", id: r.id, result: encodeFunctionResult({ abi: ACCOUNT_ABI, functionName: "dailyLimit", result: 10n ** 18n }) };
      if (d === selRem) return { jsonrpc: "2.0", id: r.id, result: encodeFunctionResult({ abi: ACCOUNT_ABI, functionName: "remainingToday", result: 5n * 10n ** 17n }) };
      if (d === selPending) return { jsonrpc: "2.0", id: r.id, error: { code: 3, message: "execution reverted" } };
      throw new Error("unexpected " + d);
    };

    const fetchFn = async (_u: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => (Array.isArray(body) ? body.map(one) : one(body)) };
    };

    const reader = new RpcChainReader("http://rpc.invalid", fetchFn as any);
    const info = await reader.spendInfo(acct);
    expect(info.dailyLimit).toBe(10n ** 18n);
    expect(info.remainingToday).toBe(5n * 10n ** 17n);
    expect(info.pendingLimit).toBeUndefined();
    expect(info.pendingExecuteAfter).toBeUndefined();
  });
});
