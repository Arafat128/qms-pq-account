import { describe, expect, it, vi } from "vitest";
import { boot } from "./harness";
import { formatUnits } from "../src/shared/validate";
import { DEFAULT_TOKENS, decodeErc20Call, findKnownToken } from "../src/shared/tokens";

const T = 120_000;

describe("exact decimal formatting (never collapses non-zero amounts to 0)", () => {
  it("formats small and exact decimal QMS values accurately", () => {
    expect(formatUnits(0n, 4)).toBe("0");
    expect(formatUnits(1_000_000_000_000n, 4)).toBe("0.000001"); // 0.000001 QMS even with maxFraction=4
    expect(formatUnits(100_000_000n, 6)).toBe("0.0000000001");   // 1e-10 QMS
    expect(formatUnits(1n, 6)).toBe("0.000000000000000001");     // 1 wei
    expect(formatUnits(123_456_789_000_000_000n, 18)).toBe("0.123456789");
    expect(formatUnits(11058n, 6, 6)).toBe("0.011058");          // USDC (6 decimals)
    expect(formatUnits(1n, 4, 6)).toBe("0.000001");              // 1 micro-USDC never shows "0"
  });
});

describe("ERC-20 token list and approve/transfer calldata decoding", () => {
  it("lists the 5 verified QMS Testnet 2 tokens", () => {
    expect(DEFAULT_TOKENS.map((t) => t.symbol)).toEqual(["WQMS", "USDC", "USDT", "WETH", "WBTC"]);
    expect(findKnownToken("0xdd4d61df875cc613e1372c78827a5f4c2741bf11")?.symbol).toBe("USDC");
  });

  it("decodes ERC-20 approve and transfer calldata cleanly", () => {
    const spender = "000000000000000000000000f5965748f828ca5813a5296f70568310cb04702e";
    const amt = (10_000n).toString(16).padStart(64, "0"); // 0.01 USDC (6 decimals)
    const app = decodeErc20Call("0x095ea7b3" + spender + amt);
    expect(app).toEqual({ kind: "approve", target: "0xF5965748F828CA5813a5296F70568310cB04702e", amount: 10_000n, unlimited: false });
    expect(formatUnits(app!.amount, 6, 6)).toBe("0.01");

    const max = "f".repeat(64);
    expect(decodeErc20Call("0x095ea7b3" + spender + max)?.unlimited).toBe(true);

    const xfer = decodeErc20Call("0xa9059cbb" + spender + amt);
    expect(xfer?.kind).toBe("transfer");
    expect(xfer?.amount).toBe(10_000n);
    expect(decodeErc20Call("0x12345678")).toBeNull();
  });
});

describe("editing on-chain daily limit through the real background", () => {
  it("lowers immediately, raises with a 48h pending increase, and cancels", async () => {
    const h = await boot(); await h.setup();
    // Default daily limit for new accounts is 10 QMS
    let init = await h.ok<any>({ type: "getAccountView" });
    expect(BigInt(init.status.dailyLimitWei)).toBe(10_000_000_000_000_000_000n);
    // Lower to 0.05 immediately
    await h.ok({ type: "setDailyLimit", dailyLimit: "0.05" });
    let v = await h.ok<any>({ type: "getAccountView" });
    expect(BigInt(v.status.dailyLimitWei)).toBe(50_000_000_000_000_000n);
    expect(v.status.pendingDailyLimit).toBeNull();

    // Raise to 0.5 QMS -> pending 48h increase
    await h.ok({ type: "setDailyLimit", dailyLimit: "0.5" });
    v = await h.ok<any>({ type: "getAccountView" });
    expect(BigInt(v.status.dailyLimitWei)).toBe(50_000_000_000_000_000n);
    expect(BigInt(v.status.pendingDailyLimit.valueWei)).toBe(500_000_000_000_000_000n);

    // Cancel pending increase
    await h.ok({ type: "cancelDailyLimitIncrease" });
    v = await h.ok<any>({ type: "getAccountView" });
    expect(v.status.pendingDailyLimit).toBeNull();
  }, T);
});

describe("QMS Testnet 2 ERC-20 balances and custom tokens (QMS-05 encrypted)", () => {
  it("fetches default token balances in one batch and adds/removes a custom token in sealed storage", async () => {
    const customAddr = "0x1111111111111111111111111111111111111111";
    const encStr = (s: string) => {
      const hex = Buffer.from(s, "utf8").toString("hex");
      return "0x" + (32).toString(16).padStart(64, "0") + s.length.toString(16).padStart(64, "0") + hex.padEnd(64, "0");
    };
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "[]"));
      const one = (r: any) => {
        if (r.method === "eth_getCode") return { jsonrpc: "2.0", id: r.id, result: "0x60806040" };
        if (r.method === "eth_call") {
          const d = String(r.params?.[0]?.data ?? "");
          if (d === "0x95d89b41") return { jsonrpc: "2.0", id: r.id, result: encStr("TEST") };
          if (d === "0x06fdde03") return { jsonrpc: "2.0", id: r.id, result: encStr("Test Token") };
          if (d === "0x313ce567") return { jsonrpc: "2.0", id: r.id, result: "0x" + (8).toString(16).padStart(64, "0") };
          if (d.startsWith("0x70a08231")) {
            const to = String(r.params?.[0]?.to ?? "").toLowerCase();
            const val = to === "0xdd4d61df875cc613e1372c78827a5f4c2741bf11" ? 11058n : to === customAddr ? 250_000_000n : 0n;
            return { jsonrpc: "2.0", id: r.id, result: "0x" + val.toString(16).padStart(64, "0") };
          }
        }
        return { jsonrpc: "2.0", id: r.id, result: "0x0" };
      };
      const payload = Array.isArray(body) ? body.map(one) : one(body);
      return { ok: true, status: 200, json: async () => payload } as any;
    });
    globalThis.fetch = fetchSpy as any;
    try {
      const h = await boot(); await h.setup();
      const list = await h.ok<any[]>({ type: "listTokenBalances" });
      expect(list).toHaveLength(5);
      expect(list.find((t) => t.symbol === "USDC")?.balanceRaw).toBe("11058");

      const added = await h.ok<any>({ type: "addToken", address: customAddr });
      expect(added).toMatchObject({ symbol: "TEST", name: "Test Token", decimals: 8, balanceRaw: "250000000", custom: true });
      // QMS-05: custom token address and symbol must live inside sealed vault appData, never plaintext
      const rawStorage = JSON.stringify([...h.local.m.entries()]);
      expect(rawStorage.toLowerCase()).not.toContain(customAddr.slice(2));
      expect(rawStorage).not.toContain("Test Token");

      const afterRemove = await h.ok<any[]>({ type: "removeToken", address: customAddr });
      expect(afterRemove).toHaveLength(5);
    } finally {
      globalThis.fetch = origFetch;
    }
  }, T);
});
