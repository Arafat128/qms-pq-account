import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { Logo } from "./Logo";
import { LeafRing } from "./ui";

const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");

describe("wallet logo and signing-key ring", () => {
  it("keeps the wallet logo upright", () => {
    const html = renderToStaticMarkup(createElement(Logo, { size: 72 }));
    expect(html).toContain('class="logo"');
    expect(html).not.toContain("spin");
    expect(read("./Logo.tsx")).not.toContain("spin");
    expect(read("../styles.css")).not.toContain(".logo.spin");
    expect(read("../popup/screens/Unlock.tsx")).not.toContain("spin");
    expect(read("../popup/screens/NoVault.tsx")).not.toContain("spin");
    expect(read("../onboarding/OnboardingApp.tsx")).not.toContain("spin");
  });

  it("labels the signing-key ring as keys used", () => {
    const html = renderToStaticMarkup(createElement(LeafRing, { used: 0, total: 1024 }));
    expect(html).toContain(">0<");
    expect(html).toContain(">used<");
    expect(html).toContain("0 of 1024 one-time keys used");
    expect(html).not.toContain("/ 1024");
  });
});
