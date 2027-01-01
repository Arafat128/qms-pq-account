import { describe, expect, it } from "vitest";
import { formatCompactUnits, formatUnits, parseAmount, toChecksumAddress, validateAddress, validateServiceUrl } from "./validate";

describe("addresses", () => {
  it("checksums per EIP-55", () => {
    expect(toChecksumAddress("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed")).toBe("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
    expect(toChecksumAddress("0xf5965748f828ca5813a5296f70568310cb04702e")).toBe("0xF5965748F828CA5813a5296F70568310cB04702e");
  });
  it("accepts lowercase and correct checksum, rejects a wrong checksum and the zero address", () => {
    expect(validateAddress("0xf5965748f828ca5813a5296f70568310cb04702e")).toEqual({ ok: true, address: "0xF5965748F828CA5813a5296F70568310cB04702e" });
    expect(validateAddress("0xF5965748F828CA5813a5296F70568310cB04702e").ok).toBe(true);
    expect(validateAddress("0xF5965748F828CA5813a5296F70568310cB04702E").ok).toBe(false);
    expect(validateAddress("0x0000000000000000000000000000000000000000").ok).toBe(false);
    expect(validateAddress("0x123").ok).toBe(false);
  });
});

describe("amounts", () => {
  it("parses exact decimal strings to wei without floats", () => {
    expect(parseAmount("0.001")).toBe(1_000_000_000_000_000n);
    expect(parseAmount("1")).toBe(10n ** 18n);
    expect(parseAmount("0.000000000000000001")).toBe(1n);
    expect(parseAmount("1.0000000000000000001")).toBeNull();
    expect(parseAmount("01")).toBeNull();
    expect(parseAmount("-1")).toBeNull();
    expect(parseAmount("1e3")).toBeNull();
    expect(parseAmount(".5")).toBeNull();
  });
  it("formats wei", () => {
    expect(formatUnits(1_250_000_000_000_000_000n, 4)).toBe("1.25");
    expect(formatUnits(1234567n * 10n ** 18n)).toBe("1,234,567");
    expect(formatUnits(0n)).toBe("0");
  });
});

describe("service URLs", () => {
  it("allows https and local http only", () => {
    expect(validateServiceUrl("https://rpc.testnet.qms.finance")).toEqual({ ok: true, url: "https://rpc.testnet.qms.finance", pattern: "https://rpc.testnet.qms.finance/*" });
    expect(validateServiceUrl("http://127.0.0.1:4337")).toMatchObject({ ok: true, url: "http://127.0.0.1:4337" });
    expect(validateServiceUrl("http://evil.example").ok).toBe(false);
    expect(validateServiceUrl("https://user:pw@rpc.example").ok).toBe(false);
    expect(validateServiceUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateServiceUrl("file:///etc/passwd").ok).toBe(false);
  });
});

describe("formatCompactUnits", () => {
  it("formats zero and exact whole/short decimals cleanly", () => {
    expect(formatCompactUnits(0n, 6, 18)).toBe("0");
    expect(formatCompactUnits(1_500_000n, 6, 6)).toBe("1.5");
    expect(formatCompactUnits(1234n * 10n ** 18n, 6, 18)).toBe("1,234");
  });

  it("truncates long fractional balances to 6 decimals without rounding up", () => {
    expect(formatCompactUnits(18409817950189910n, 6, 18)).toBe("0.018409");
    expect(formatCompactUnits(1079904854027740n, 6, 18)).toBe("0.001079");
    expect(formatCompactUnits(100000001n, 6, 8)).toBe("1");
  });

  it("never hides a tiny nonzero balance as 0", () => {
    expect(formatCompactUnits(1n, 6, 18)).toBe("<0.000001");
    expect(formatCompactUnits(999_999_999_999n, 6, 18)).toBe("<0.000001");
    expect(formatCompactUnits(1n, 6, 8)).toBe("<0.000001");
    expect(formatCompactUnits(1n, 6, 6)).toBe("0.000001");
    expect(formatCompactUnits(1n, 2, 6)).toBe("<0.01");
  });
});
