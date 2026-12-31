import { describe, expect, it } from "vitest";
import { parseAmount } from "../src/shared/validate";

describe("PQO-04: parseAmount must reject fractional digits exceeding token decimals", () => {
  it("returns null instead of silently multiplying USDC (6 decimals) when >6 fractional digits are passed", () => {
    // 0.1234567 with 6 decimals must be rejected (null), NOT parsed as 1_234_567n (1.234567 USDC = 10x!)
    expect(parseAmount("0.1234567", 6)).toBeNull();
    // 0.500000000000000000 with 6 decimals must be rejected, NOT parsed as 500_000_000_000 USDC (10^12x!)
    expect(parseAmount("0.500000000000000000", 6)).toBeNull();
    // 1.000000001 with 8 decimals (WBTC) must be rejected
    expect(parseAmount("1.000000001", 8)).toBeNull();
    // Valid 6-decimal amount still works
    expect(parseAmount("1.234567", 6)).toBe(1_234_567n);
  });
});
