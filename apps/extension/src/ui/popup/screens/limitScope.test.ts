import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");

describe("daily limit scope label", () => {
  it("labels the Home daily limit as native QMS only and explains what is not capped", () => {
    const home = read("./Home.tsx");
    expect(home).toContain("Daily limit (native QMS only)");
    expect(home).toContain("Sends to allowlisted targets and ERC-20 or NFT transfers are not capped by this limit.");
  });
  it("labels the new-account daily limit as native QMS only", () => {
    const accounts = read("./Accounts.tsx");
    expect(accounts).toContain("Daily sending limit (QMS, native QMS only)");
    expect(accounts).toContain("Native QMS only: allowlisted targets and ERC-20 or NFT transfers are not capped.");
  });
  it("labels the send review daily limit as native QMS only", () => {
    expect(read("./Send.tsx")).toContain("Daily limit left today (native QMS only)");
  });
});
