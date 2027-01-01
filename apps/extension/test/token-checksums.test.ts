import { afterEach, describe, expect, it } from "vitest";
import { decodeFunctionData, getAddress } from "../../../packages/wallet-core/node_modules/viem/_esm/index.js";
import { ACCOUNT_ABI } from "../../../packages/wallet-core/src/userop.ts";
import { boot, RECIPIENT } from "./harness";
import { DEFAULT_TOKENS, encodeTransfer } from "../src/shared/tokens";
import { toChecksumAddress, validateAddress } from "../src/shared/validate";

const T = 120_000;
const USDT = "0x5D1386fC130143F92511bC2D18124D3E414ed429";
const WBTC = "0x5eBfE302200a5b22E182a5C0D10444Fe44b2A678";
const OLD_USDT = "0x5D1386fc130143F92511bC2d18124D3e414ed429";
const OLD_WBTC = "0x5eBfE302200a5b22e182a5C0d10444Fe44b2A678";
const CUSTOM = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
const BAD_RECIPIENT = "0xF5965748F828CA5813a5296F70568310cB04702E";
const word = (n: bigint | number) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const encStr = (s: string) => {
  const b = Buffer.from(s, "utf8");
  return "0x" + word(32).slice(2) + word(b.length).slice(2) + b.toString("hex").padEnd(64, "0");
};
const orig = globalThis.fetch;
afterEach(() => { globalThis.fetch = orig; });

function mock(discovered: string[] = []) {
  globalThis.fetch = (async (url: any, init?: any) => {
    if (String(url).includes("/api/v2/addresses/")) {
      return new Response(JSON.stringify(discovered.map((a) => ({ token: { address_hash: a, type: "ERC-20" }, value: "100" }))), { status: 200 });
    }
    const body = JSON.parse(String(init?.body ?? "[]"));
    const one = (r: any) => {
      const d = String(r.params?.[0]?.data ?? "");
      let result = "0x";
      let error: any;
      if (r.method === "eth_getCode") result = "0x60806040";
      else if (r.method === "eth_call") {
        if (d === "0x95d89b41") result = encStr("TEST");
        else if (d === "0x06fdde03") result = encStr("Test Token");
        else if (d === "0x313ce567") result = word(8);
        else if (d.startsWith("0x70a08231")) result = word(100_000_000);
        else if (d === "0xffa1ad74") error = { code: 3, message: "execution reverted", data: "0x" };
      }
      return error ? { jsonrpc: "2.0", id: r.id, error } : { jsonrpc: "2.0", id: r.id, result };
    };
    const payload = Array.isArray(body) ? body.map(one) : one(body);
    return { ok: true, status: 200, json: async () => payload } as any;
  }) as any;
}

function lastCall(h: Awaited<ReturnType<typeof boot>>): [string, bigint, string] {
  return decodeFunctionData({ abi: ACCOUNT_ABI, data: h.net.sent.at(-1)!.callData }).args as unknown as [string, bigint, string];
}

describe("token address checksums", () => {
  it("every built-in token address is correctly checksummed and passes validateAddress", () => {
    for (const t of DEFAULT_TOKENS) {
      expect(validateAddress(t.address), t.symbol).toEqual({ ok: true, address: t.address });
      expect(t.address, t.symbol).toBe(getAddress(t.address.toLowerCase()));
    }
    expect(DEFAULT_TOKENS.find((t) => t.symbol === "USDT")).toMatchObject({ address: USDT, decimals: 6 });
    expect(DEFAULT_TOKENS.find((t) => t.symbol === "WBTC")).toMatchObject({ address: WBTC, decimals: 8 });
  });

  it.each([
    { symbol: "USDT", address: USDT, stale: OLD_USDT, amount: "1.25", raw: 1_250_000n, decimals: 6 },
    { symbol: "WBTC", address: WBTC, stale: OLD_WBTC, amount: "0.00000003", raw: 3n, decimals: 8 },
  ])("reviews and sends $symbol, including a stale mixed-case token address", async (t) => {
    mock();
    const h = await boot(); await h.setup();
    expect(validateAddress(t.stale).ok).toBe(false);
    const stale = await h.ok<any>({ type: "reviewTokenSend", token: t.stale, to: RECIPIENT, amount: t.amount });
    expect(stale.token).toMatchObject({ address: t.address, symbol: t.symbol, decimals: t.decimals, amountRaw: t.raw.toString() });
    const review = await h.ok<any>({ type: "reviewTokenSend", token: t.address, to: RECIPIENT, amount: t.amount });
    expect(review.to.toLowerCase()).toBe(RECIPIENT.toLowerCase());
    expect(review.token).toMatchObject({ address: t.address, symbol: t.symbol, decimals: t.decimals, amountRaw: t.raw.toString() });
    expect(review.tokenProblem).toBeNull();
    expect(review.insufficient).toBe(false);
    expect((await h.ok<any>({ type: "send", reviewId: review.reviewId })).status).toBe("included");
    const [dest, value, data] = lastCall(h);
    expect(dest.toLowerCase()).toBe(t.address.toLowerCase());
    expect(value).toBe(0n);
    expect(data.toLowerCase()).toBe(encodeTransfer(RECIPIENT, t.raw));
  }, T);

  it("sends a stored custom token saved with a bad mixed-case checksum", async () => {
    mock();
    const h = await boot(); await h.setup();
    expect(validateAddress(CUSTOM).ok).toBe(false);
    const normalized = toChecksumAddress(CUSTOM);
    await h.core().putAppData("tokens", JSON.stringify([{ address: CUSTOM, symbol: "TEST", name: "Test Token", decimals: 8, custom: true }]));
    const list = await h.ok<any[]>({ type: "listTokenBalances" });
    expect(list.find((t) => t.symbol === "TEST")).toMatchObject({ address: normalized, custom: true });
    const review = await h.ok<any>({ type: "reviewTokenSend", token: CUSTOM, to: RECIPIENT, amount: "0.5" });
    expect(review.token).toMatchObject({ address: normalized, symbol: "TEST", amountRaw: "50000000" });
    expect(review.insufficient).toBe(false);
    expect((await h.ok<any>({ type: "send", reviewId: review.reviewId })).status).toBe("included");
    const [dest, , data] = lastCall(h);
    expect(dest.toLowerCase()).toBe(CUSTOM.toLowerCase());
    expect(data.toLowerCase()).toBe(encodeTransfer(RECIPIENT, 50_000_000n));
  }, T);

  it("lists and reviews a discovered token with a bad mixed-case checksum", async () => {
    mock([CUSTOM]);
    const h = await boot(); await h.setup();
    const normalized = toChecksumAddress(CUSTOM);
    const list = await h.ok<any[]>({ type: "listTokenBalances" });
    expect(list.find((t) => t.detected)).toMatchObject({ address: normalized, detected: true });
    const review = await h.ok<any>({ type: "reviewTokenSend", token: CUSTOM, to: RECIPIENT, amount: "1" });
    expect(review.token.address).toBe(normalized);
  }, T);

  it("keeps strict checksum validation for recipients and still rejects malformed, zero and unknown tokens", async () => {
    mock();
    const h = await boot(); await h.setup();
    const before = h.net.sent.length;
    for (const token of [USDT, OLD_USDT, WBTC]) {
      expect(await h.call<any>({ type: "reviewTokenSend", token, to: BAD_RECIPIENT, amount: "1" })).toMatchObject({ ok: false, code: "BAD_ADDRESS", error: expect.stringContaining("Checksum mismatch") });
    }
    expect(await h.call<any>({ type: "reviewSend", to: BAD_RECIPIENT, amount: "1" })).toMatchObject({ ok: false, code: "BAD_ADDRESS" });
    for (const token of ["0x" + "0".repeat(40), "0x" + "z".repeat(40)]) {
      expect((await h.call<any>({ type: "reviewTokenSend", token, to: RECIPIENT, amount: "1" })).ok).toBe(false);
    }
    expect(await h.call<any>({ type: "reviewTokenSend", token: CUSTOM, to: RECIPIENT, amount: "1" })).toMatchObject({ ok: false, code: "UNKNOWN_TOKEN" });
    expect((await h.call<any>({ type: "addToken", address: CUSTOM })).ok).toBe(false);
    expect(h.net.sent.length).toBe(before);
  }, T);
});
