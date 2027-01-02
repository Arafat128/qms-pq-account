import { describe, expect, it } from "vitest";
import { RpcChainReader } from "../src/chain.ts";

describe("landed-log scan deadline", () => {
  it("a hung eth_getLogs scan hits the overall scan deadline", async () => {
    const fetchFn = () => new Promise<never>(() => {});
    const reader = new RpcChainReader("http://rpc.invalid", fetchFn as any, undefined, undefined, { requestTimeoutMs: 40, deadlineMs: 40 }, { logDeadlineMs: 40, scanDeadlineMs: 80 });
    const t0 = Date.now();
    const err = await reader.landedUserOps("0x00000000000000000000000000000000000000aa").catch((e) => e);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(err.code).toBe("CHAIN");
    expect(String(err.message)).toMatch(/timeout|timed out|could not|couldn't|failed/i);
  });
});
