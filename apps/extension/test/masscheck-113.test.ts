// v1.1.3 mass check regressions:
// MC-01 a token send above the balance (or over the token daily cap) reports that reason even when the bundler
//       estimate fails because the transfer would revert.
// MC-02 token daily limits accept tokens with more than 18 decimals.
// MC-03 token daily limit amounts may be up to 74 characters, like token send amounts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { boot, RECIPIENT } from "./harness";
import { DEFAULT_TOKENS } from "../src/shared/tokens";
import { parseRequest } from "../src/shared/messages";

const USDT = DEFAULT_TOKENS.find((t) => t.symbol === "USDT")!.address;
const CUSTOM = "0x1111111111111111111111111111111111111111";
const T = 120_000;
const word = (n: bigint | number) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const encStr = (s: string) => "0x" + (32).toString(16).padStart(64, "0") + s.length.toString(16).padStart(64, "0") + Buffer.from(s, "utf8").toString("hex").padEnd(64, "0");
const orig = globalThis.fetch;
afterEach(() => { globalThis.fetch = orig; vi.restoreAllMocks(); });

function mockRpc(o: { balance: bigint | null; decimals?: number; version?: string; limit?: bigint; remaining?: bigint }) {
  globalThis.fetch = (async (url: any, init?: any) => {
    if (String(url).includes("/api/v2/addresses/")) return { ok: true, status: 200, json: async () => [] } as any;
    const body = JSON.parse(String(init?.body ?? "[]"));
    const one = (r: any) => {
      const d = String(r.params?.[0]?.data ?? "");
      let result: any = "0x";
      let error: any;
      if (r.method === "eth_getCode") result = "0x60806040";
      else if (r.method === "eth_call") {
        if (d === "0x95d89b41") result = encStr("BIG");
        else if (d === "0x06fdde03") result = encStr("Big Decimals");
        else if (d === "0x313ce567") result = word(o.decimals ?? 6);
        else if (d.startsWith("0x70a08231")) { if (o.balance === null) error = { code: -32000, message: "unavailable" }; else result = word(o.balance); }
        else if (d === "0xffa1ad74") result = encStr(o.version ?? "2.2");
        else if (d.startsWith("0xa8a839ed")) result = o.limit === undefined ? "0x" : word(o.limit);
        else if (d.startsWith("0x45bc2138")) result = o.remaining === undefined ? "0x" : word(o.remaining);
        else if (d.startsWith("0xb183c1e0")) result = word(0);
      }
      return error ? { jsonrpc: "2.0", id: r.id, error } : { jsonrpc: "2.0", id: r.id, result };
    };
    return { ok: true, status: 200, json: async () => (Array.isArray(body) ? body.map(one) : one(body)) } as any;
  }) as any;
}

async function failEstimates(h: any) {
  const { CoreError } = await import("@qms-pq/wallet-core");
  h.net.estimate = async () => { throw new CoreError("BUNDLER", "eth_estimateUserOperationGas: execution reverted"); };
}

describe("v1.1.3 mass check", () => {
  it("MC-01 amount above the token balance reports 'Not enough' when the estimate fails", async () => {
    mockRpc({ balance: 0n });
    const h = await boot(); await h.setup();
    await failEstimates(h);
    const r = await h.call<any>({ type: "reviewTokenSend", token: USDT, to: RECIPIENT, amount: "0.000001" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("TOKEN_BLOCKED");
    expect(r.error).toMatch(/Not enough USDT/);
  }, T);

  it("MC-01 unreadable token balance reports it when the estimate fails", async () => {
    mockRpc({ balance: null });
    const h = await boot(); await h.setup();
    await failEstimates(h);
    const r = await h.call<any>({ type: "reviewTokenSend", token: USDT, to: RECIPIENT, amount: "0.000001" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("TOKEN_BLOCKED");
    expect(r.error).toMatch(/Couldn't read/);
  }, T);

  it("MC-01 token daily cap of 0 reports the cap when the estimate fails", async () => {
    mockRpc({ balance: 5_000_000n, version: "2.4", limit: 0n, remaining: 0n });
    const h = await boot(); await h.setup();
    await failEstimates(h);
    const r = await h.call<any>({ type: "reviewTokenSend", token: USDT, to: RECIPIENT, amount: "1" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("TOKEN_BLOCKED");
    expect(r.error).toMatch(/daily limit for USDT is 0/);
  }, T);

  it("MC-01 an estimate failure with enough balance and no cap problem is still reported as is", async () => {
    mockRpc({ balance: 5_000_000n });
    const h = await boot(); await h.setup();
    await failEstimates(h);
    const r = await h.call<any>({ type: "reviewTokenSend", token: USDT, to: RECIPIENT, amount: "1" });
    expect(r.ok).toBe(false);
    expect(r.code).not.toBe("TOKEN_BLOCKED");
  }, T);

  it("MC-02 a token daily limit for a token with 24 decimals is parsed by its decimals", async () => {
    mockRpc({ balance: 0n, decimals: 24, version: "2.4", limit: 0n, remaining: 0n });
    const h = await boot(); await h.setup();
    await h.ok({ type: "addToken", address: CUSTOM });
    const r = await h.call<any>({ type: "setTokenDailyLimit", token: CUSTOM, limit: "1.000000000000000000000001" });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const tooPrecise = await h.call<any>({ type: "setTokenDailyLimit", token: CUSTOM, limit: "0.0000000000000000000000001" });
    expect(tooPrecise.ok).toBe(false);
    expect(tooPrecise.code).toBe("BAD_LIMIT");
  }, T);

  it("MC-03 token daily limit amounts up to 74 characters pass the message check", () => {
    const long = "1." + "0".repeat(35) + "1";
    expect(long.length).toBeLessThanOrEqual(74);
    expect(parseRequest({ type: "setTokenDailyLimit", token: CUSTOM, limit: "1" + "0".repeat(45) })).not.toBeNull();
    expect(parseRequest({ type: "setTokenDailyLimit", token: CUSTOM, limit: "1" + "0".repeat(74) })).toBeNull();
    expect(parseRequest({ type: "setDailyLimit", dailyLimit: "1" + "0".repeat(45) })).toBeNull();
  });
});
