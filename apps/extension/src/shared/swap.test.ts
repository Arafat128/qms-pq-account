import { describe, expect, it } from "vitest";
import {
  buildSwapPath,
  computeMinOut,
  decodeAddressWord,
  decodeGetAmountsOut,
  encodeAllowance,
  encodeApprove,
  encodeGetAmountsOut,
  encodeGetPair,
  encodeSwapExactTokensForTokens,
  formatSwapActivityLabel,
  formatSwapRate,
  needsApproval,
  QWAP_ROUTER_ADDRESS,
  SWAP_TOKENS,
  WQMS_ADDRESS,
} from "./swap";

const bySym = (s: string) => SWAP_TOKENS.find((t) => t.symbol === s)!;
const WQMS = bySym("WQMS");
const USDC = bySym("USDC");
const USDT = bySym("USDT");
const WBTC = bySym("WBTC");

describe("QWAP swap path, math, approval, and calldata encoding", () => {
  it("builds direct paths when either token is WQMS or a direct pair exists, and 2-hop via WQMS otherwise", () => {
    expect(buildSwapPath(WQMS.address, USDC.address)).toEqual([WQMS.address, USDC.address]);
    expect(buildSwapPath(USDC.address, WQMS.address)).toEqual([USDC.address, WQMS.address]);
    expect(buildSwapPath(USDT.address, WBTC.address, false)).toEqual([USDT.address, WQMS_ADDRESS, WBTC.address]);
    expect(buildSwapPath(USDT.address, WBTC.address, true)).toEqual([USDT.address, WBTC.address]);
  });

  it("blocks same-token and unknown-token swaps", () => {
    expect(() => buildSwapPath(USDC.address, USDC.address)).toThrow(/different tokens/i);
    expect(() => buildSwapPath(USDC.address.toLowerCase(), USDC.address.toUpperCase())).toThrow(/different tokens/i);
    expect(() => buildSwapPath("0x0000000000000000000000000000000000000001", USDC.address)).toThrow(/built-in/i);
  });

  it("computes minOut accurately across 0.1%, 0.5%, and 1% slippage for 6, 8, and 18 decimals", () => {
    // 100 USDC (6 dec)
    expect(computeMinOut(100_000_000n, 10)).toBe(99_900_000n);
    expect(computeMinOut(100_000_000n, 50)).toBe(99_500_000n);
    expect(computeMinOut(100_000_000n, 100)).toBe(99_000_000n);
    // 1 WBTC (8 dec)
    expect(computeMinOut(100_000_000n, 50)).toBe(99_500_000n);
    // 1 WETH (18 dec)
    expect(computeMinOut(10n ** 18n, 50)).toBe(995n * 10n ** 15n);
    // Zero output -> zero minOut
    expect(computeMinOut(0n, 50)).toBe(0n);
  });

  it("detects when exact approval is needed", () => {
    expect(needsApproval(0n, 1_000_000n)).toBe(true);
    expect(needsApproval(999_999n, 1_000_000n)).toBe(true);
    expect(needsApproval(1_000_000n, 1_000_000n)).toBe(false);
    expect(needsApproval(2_000_000n, 1_000_000n)).toBe(false);
    expect(needsApproval(0n, 0n)).toBe(false);
  });

  it("encodes exact approve, allowance, and getPair calldata", () => {
    const app = encodeApprove(QWAP_ROUTER_ADDRESS, 1_000_000n);
    expect(app.slice(0, 10)).toBe("0x095ea7b3");
    expect(app.length).toBe(2 + 8 + 64 + 64);
    expect(BigInt("0x" + app.slice(74))).toBe(1_000_000n);

    const allow = encodeAllowance("0xf8892d608E2c3b1CdA76aF117AA4373c263015b8", QWAP_ROUTER_ADDRESS);
    expect(allow.slice(0, 10)).toBe("0xdd62ed3e");
    expect(allow.length).toBe(2 + 8 + 64 + 64);

    const pair = encodeGetPair(USDT.address, WBTC.address);
    expect(pair.slice(0, 10)).toBe("0xe6a43905");
    expect(pair.length).toBe(2 + 8 + 64 + 64);

    expect(decodeAddressWord("0x" + "0".repeat(64))).toBeNull();
    expect(decodeAddressWord("0x" + "0".repeat(24) + QWAP_ROUTER_ADDRESS.slice(2).toLowerCase())).toBe(QWAP_ROUTER_ADDRESS);
  });

  it("encodes and decodes getAmountsOut and blocks zero amountIn", () => {
    expect(() => encodeGetAmountsOut(0n, [WQMS.address, USDC.address])).toThrow(/greater than zero/i);
    const data = encodeGetAmountsOut(10n ** 18n, [WQMS.address, USDC.address]);
    expect(data.slice(0, 10)).toBe("0xd06ca61f");
    // 2 head words + 1 length word + 2 address words = 5 words
    expect(data.length).toBe(2 + 8 + 5 * 64);

    const encodedReturn =
      "0x" +
      "20".padStart(64, "0") +
      "3".padStart(64, "0") +
      (1_000_000n).toString(16).padStart(64, "0") +
      (5n * 10n ** 17n).toString(16).padStart(64, "0") +
      (2500n).toString(16).padStart(64, "0");
    expect(decodeGetAmountsOut(encodedReturn)).toEqual([1_000_000n, 5n * 10n ** 17n, 2500n]);
    expect(decodeGetAmountsOut("0x")).toBeNull();
  });

  it("encodes swapExactTokensForTokens for both 2-token and 3-token paths", () => {
    const acct = "0xf8892d608E2c3b1CdA76aF117AA4373c263015b8";
    const data = encodeSwapExactTokensForTokens({
      amountIn: 1_000_000n,
      amountOutMin: 995_000n,
      path: [USDT.address, WQMS.address, WBTC.address],
      to: acct,
      deadline: 1_800_000_000n,
    });
    expect(data.slice(0, 10)).toBe("0x38ed1739");
    // 5 head words + 1 len word + 3 path words = 9 words
    expect(data.length).toBe(2 + 8 + 9 * 64);
    // Offset word (word 2) = 0xa0
    expect(BigInt("0x" + data.slice(10 + 128, 10 + 192))).toBe(0xa0n);
    // Length word (word 5) = 3
    expect(BigInt("0x" + data.slice(10 + 320, 10 + 384))).toBe(3n);
    expect(() =>
      encodeSwapExactTokensForTokens({
        amountIn: 0n,
        amountOutMin: 0n,
        path: [WQMS.address, USDC.address],
        to: acct,
        deadline: 1_800_000_000n,
      }),
    ).toThrow(/greater than zero/i);
  });

  it("formats swap rates and activity labels accurately across mixed decimals", () => {
    // 1 WQMS (18 dec) -> 0.5 USDC (6 dec)
    expect(formatSwapRate(10n ** 18n, 18, "WQMS", 500_000n, 6, "USDC")).toBe("1 WQMS ≈ 0.5 USDC");
    // 100 USDT (6 dec) -> 0.001 WBTC (8 dec) => 1 USDT ≈ 0.00001 WBTC
    expect(formatSwapRate(100_000_000n, 6, "USDT", 100_000n, 8, "WBTC")).toBe("1 USDT ≈ 0.00001 WBTC");
    // 1 WETH (18 dec) -> 2500 USDC (6 dec)
    expect(formatSwapRate(10n ** 18n, 18, "WETH", 2_500_000_000n, 6, "USDC")).toBe("1 WETH ≈ 2,500 USDC");
    expect(formatSwapActivityLabel(10n ** 18n, 18, "WQMS", 500_000n, 6, "USDC")).toBe("Swap 1 WQMS → 0.5 USDC");
  });
});
