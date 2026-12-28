import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { resolveKnownToken, TokenIcon, type KnownTokenSymbol } from "./TokenIcon";

describe("TokenIcon", () => {
  const OFFICIAL: KnownTokenSymbol[] = ["QMS", "WQMS", "USDC", "USDT", "ETH", "WETH", "BTC", "WBTC", "DAI"];

  it("resolves all supported official symbols case-insensitively", () => {
    for (const sym of OFFICIAL) {
      expect(resolveKnownToken(sym)).toBe(sym);
      expect(resolveKnownToken(sym.toLowerCase())).toBe(sym);
      expect(resolveKnownToken(` ${sym} `)).toBe(sym);
    }
    expect(resolveKnownToken("FOOBAR")).toBeNull();
  });

  it("renders distinct official branded marks for each supported token", () => {
    const rendered = new Map<string, string>();
    for (const sym of OFFICIAL) {
      const html = renderToStaticMarkup(createElement(TokenIcon, { symbol: sym, size: 32 }));
      expect(html).toContain(`data-token-icon="${sym}"`);
      expect(html).toContain(`aria-label="${sym} icon"`);
      expect(html).not.toContain("http://");
      expect(html).not.toContain("https://");
      rendered.set(sym, html);
    }
    expect(rendered.get("USDC")).toContain("<svg");
    expect(rendered.get("USDT")).toContain("#26A17B");
    expect(rendered.get("ETH")).toContain("#627EEA");
    expect(rendered.get("BTC")).toContain("#F7931A");
    expect(rendered.get("DAI")).toContain("#F5AC37");
    expect(rendered.get("QMS")).toContain('src="/tokens/qms.png"');
    expect(rendered.get("WQMS")).toContain('src="/tokens/qms.png"');
    expect(rendered.get("QMS")).not.toBe(rendered.get("WQMS"));
    expect(rendered.get("ETH")).not.toBe(rendered.get("WETH"));
    expect(rendered.get("BTC")).not.toBe(rendered.get("WBTC"));
  });

  it("renders a clean deterministic 2-letter monogram fallback for unknown custom ERC-20 tokens", () => {
    const html = renderToStaticMarkup(createElement(TokenIcon, { symbol: "MYTOK", size: 32 }));
    expect(html).toContain('data-token-icon="FALLBACK"');
    expect(html).toContain(">MY<");
  });
});
