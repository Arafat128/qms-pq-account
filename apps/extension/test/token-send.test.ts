// Send screen token transfers: reviewTokenSend builds execute(token, 0, transfer(recipient, amount)), checks the token
// balance, and the send goes through the same path as a native send. Before this, the popup could only send native QMS.
import { describe, expect, it, vi } from "vitest";
import { decodeFunctionData } from "../../../packages/wallet-core/node_modules/viem/_esm/index.js";
import { ACCOUNT_ABI } from "../../../packages/wallet-core/src/userop.ts";
import { boot, RECIPIENT } from "./harness";
import { DEFAULT_TOKENS, encodeTransfer, parseTokenAmount } from "../src/shared/tokens";

const T = 120_000;
const USDC = DEFAULT_TOKENS.find((t) => t.symbol === "USDC")!.address;
const WQMS = DEFAULT_TOKENS.find((t) => t.symbol === "WQMS")!.address;
const CUSTOM = "0x1111111111111111111111111111111111111111";

const encStr = (s: string) => "0x" + (32).toString(16).padStart(64, "0") + s.length.toString(16).padStart(64, "0") + Buffer.from(s, "utf8").toString("hex").padEnd(64, "0");
const word = (n: bigint) => "0x" + n.toString(16).padStart(64, "0");

/** Fakes the token RPC reads: balances per token, ERC-20 metadata for CUSTOM. */
function fakeTokenRpc(balances: Record<string, bigint>) {
  const orig = globalThis.fetch;
  globalThis.fetch = vi.fn(async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "[]"));
    const one = (r: any) => {
      const to = String(r.params?.[0]?.to ?? "").toLowerCase();
      if (r.method === "eth_getCode") return { jsonrpc: "2.0", id: r.id, result: "0x60806040" };
      if (r.method === "eth_call") {
        const d = String(r.params?.[0]?.data ?? "");
        if (d === "0x95d89b41") return { jsonrpc: "2.0", id: r.id, result: encStr("TEST") };
        if (d === "0x06fdde03") return { jsonrpc: "2.0", id: r.id, result: encStr("Test Token") };
        if (d === "0x313ce567") return { jsonrpc: "2.0", id: r.id, result: word(8n) };
        if (d.startsWith("0x70a08231")) return { jsonrpc: "2.0", id: r.id, result: word(balances[to] ?? 0n) };
      }
      return { jsonrpc: "2.0", id: r.id, result: "0x" };
    };
    const payload = Array.isArray(body) ? body.map(one) : one(body);
    return { ok: true, status: 200, json: async () => payload } as any;
  }) as any;
  return () => { globalThis.fetch = orig; };
}

describe("token sends from the Send screen", () => {
  it("parses token amounts by the token's decimals, including decimals above 18", () => {
    expect(parseTokenAmount("1.5", 6)).toBe(1_500_000n);
    expect(parseTokenAmount("0.00000001", 8)).toBe(1n);
    expect(parseTokenAmount("1.0000001", 6)).toBeNull();
    expect(parseTokenAmount("2", 24)).toBe(2n * 10n ** 24n);
    expect(encodeTransfer(RECIPIENT, 5n)).toBe("0xa9059cbb" + "0".repeat(24) + RECIPIENT.slice(2) + "5".padStart(64, "0"));
  });

  it("reviews and sends a USDC transfer as execute(USDC, 0, transfer(recipient, amount))", async () => {
    const restore = fakeTokenRpc({ [USDC.toLowerCase()]: 5_000_000n });
    try {
      const h = await boot(); await h.setup();
      const review = await h.ok<any>({ type: "reviewTokenSend", token: USDC, to: RECIPIENT, amount: "1.25" });
      expect(review.to.toLowerCase()).toBe(RECIPIENT.toLowerCase());
      expect(review.token).toMatchObject({ symbol: "USDC", decimals: 6, amountRaw: "1250000", balanceRaw: "5000000" });
      expect(review.tokenProblem).toBeNull();
      expect(review.insufficient).toBe(false);
      expect(review.valueWei).toBe("0");
      const sent = await h.ok<any>({ type: "send", reviewId: review.reviewId });
      expect(sent.status).toBe("included");
      const op = h.net.sent.at(-1)!;
      const outer = decodeFunctionData({ abi: ACCOUNT_ABI, data: op.callData });
      expect(outer.functionName).toBe("execute");
      const [dest, value, data] = outer.args as [string, bigint, string];
      expect(dest.toLowerCase()).toBe(USDC.toLowerCase());
      expect(value).toBe(0n);
      expect(data.toLowerCase()).toBe(encodeTransfer(RECIPIENT, 1_250_000n));
      const act = await h.ok<any[]>({ type: "getActivity" });
      expect(act.some((a) => a.kind === "transfer" && String(a.token).toLowerCase() === USDC.toLowerCase() && a.tokenAmount === "1250000")).toBe(true);
    } finally { restore(); }
  }, T);

  it("blocks a token send above the token balance, and sends nothing", async () => {
    const restore = fakeTokenRpc({ [WQMS.toLowerCase()]: 10n ** 15n });
    try {
      const h = await boot(); await h.setup();
      const before = h.net.sent.length;
      const review = await h.ok<any>({ type: "reviewTokenSend", token: WQMS, to: RECIPIENT, amount: "0.5" });
      expect(review.insufficient).toBe(true);
      expect(review.tokenProblem).toMatch(/Not enough WQMS/);
      const r = await h.call<any>({ type: "send", reviewId: review.reviewId });
      expect(r.ok).toBe(false);
      expect(r.code).toBe("TOKEN_BLOCKED");
      expect(h.net.sent.length).toBe(before);
    } finally { restore(); }
  }, T);

  it("sends a custom-added token with its own decimals, and refuses tokens not in the list", async () => {
    const restore = fakeTokenRpc({ [CUSTOM]: 300_000_000n });
    try {
      const h = await boot(); await h.setup();
      const unknown = await h.call<any>({ type: "reviewTokenSend", token: CUSTOM, to: RECIPIENT, amount: "1" });
      expect(unknown.ok).toBe(false);
      expect(unknown.code).toBe("UNKNOWN_TOKEN");
      await h.ok({ type: "addToken", address: CUSTOM });
      const tooPrecise = await h.call<any>({ type: "reviewTokenSend", token: CUSTOM, to: RECIPIENT, amount: "0.000000001" });
      expect(tooPrecise.ok).toBe(false);
      expect(tooPrecise.code).toBe("BAD_AMOUNT");
      const review = await h.ok<any>({ type: "reviewTokenSend", token: CUSTOM, to: RECIPIENT, amount: "1.5" });
      expect(review.token).toMatchObject({ symbol: "TEST", decimals: 8, amountRaw: "150000000" });
      const sent = await h.ok<any>({ type: "send", reviewId: review.reviewId });
      expect(sent.status).toBe("included");
      const [, , data] = decodeFunctionData({ abi: ACCOUNT_ABI, data: h.net.sent.at(-1)!.callData }).args as [string, bigint, string];
      expect(data.toLowerCase()).toBe(encodeTransfer(RECIPIENT, 150_000_000n));
    } finally { restore(); }
  }, T);

  it("refuses sending a token to the token contract itself", async () => {
    const restore = fakeTokenRpc({ [USDC.toLowerCase()]: 5_000_000n });
    try {
      const h = await boot(); await h.setup();
      const r = await h.call<any>({ type: "reviewTokenSend", token: USDC, to: USDC, amount: "1" });
      expect(r.ok).toBe(false);
      expect(r.code).toBe("BAD_ADDRESS");
    } finally { restore(); }
  }, T);

  it("discovers held ERC-20 tokens from the explorer and sends them; explorer failure keeps known tokens", async () => {
    const LP = "0x2222222222222222222222222222222222222222";
    const NFT = "0x3333333333333333333333333333333333333333";
    const ZERO_BAL = "0x4444444444444444444444444444444444444444";
    const restore = fakeTokenRpc({ [LP]: 700n, [NFT]: 1n, [ZERO_BAL]: 0n });
    try {
      const inner = globalThis.fetch;
      let down = false;
      globalThis.fetch = (async (url: any, init?: any) => {
        if (String(url).includes("/api/v2/addresses/")) {
          if (down) throw new Error("explorer down");
          return { ok: true, status: 200, json: async () => [
            { token: { address_hash: LP, type: "ERC-20" }, value: "700" },
            { token: { address_hash: NFT, type: "ERC-721" }, value: "1" },
            { token: { address_hash: ZERO_BAL, type: "ERC-20" }, value: "5" },
            { token: { address_hash: "invalid", type: "ERC-20" }, value: "5" },
          ] } as any;
        }
        return inner(url, init);
      }) as any;
      const h = await boot(); await h.setup();
      const list = await h.ok<any[]>({ type: "listTokenBalances" });
      expect(list.find((t) => t.address === LP)).toMatchObject({ symbol: "TEST", decimals: 8, balanceRaw: "700", detected: true });
      expect(list.some((t) => t.address === NFT || t.address === ZERO_BAL)).toBe(false);
      const review = await h.ok<any>({ type: "reviewTokenSend", token: LP, to: RECIPIENT, amount: "0.000001" });
      const sent = await h.ok<any>({ type: "send", reviewId: review.reviewId });
      expect(sent.status).toBe("included");
      const [dest] = decodeFunctionData({ abi: ACCOUNT_ABI, data: h.net.sent.at(-1)!.callData }).args as [string, bigint, string];
      expect(dest.toLowerCase()).toBe(LP);

      down = true;
      const h2 = await boot(); await h2.setup();
      const fallback = await h2.ok<any[]>({ type: "listTokenBalances" });
      expect(fallback.map((t) => t.symbol)).toEqual(DEFAULT_TOKENS.map((t) => t.symbol));
    } finally { restore(); }
  }, T);

  it("native sends are unchanged: reviewSend still sends value to the recipient", async () => {
    const h = await boot(); await h.setup();
    const review = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    expect(review.token).toBeUndefined();
    await h.ok({ type: "send", reviewId: review.reviewId });
    const [dest, value] = decodeFunctionData({ abi: ACCOUNT_ABI, data: h.net.sent.at(-1)!.callData }).args as [string, bigint, string];
    expect(dest.toLowerCase()).toBe(RECIPIENT.toLowerCase());
    expect(value).toBe(10n ** 12n);
  }, T);
});
