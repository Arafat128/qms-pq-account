// W3-01 regression: the dapp approval screen must show the full ERC-20 spender/recipient address
// (not truncated to 4+4 hex) and compute the look-alike warning on the spender/recipient inside calldata.
import { describe, expect, it } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { boot } from "./harness";
import { DEFAULT_TOKENS } from "../src/shared/tokens";
import { AddressBlock } from "../src/ui/components/ui";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const T = 120_000;
const USDC = DEFAULT_TOKENS.find((t) => t.symbol === "USDC")!.address;
const KNOWN = "0x52908400098527886E0F7030069857D2E4169EE7";
const LOOKALIKE = "0x5290" + "11".repeat(16) + "9ee7"; // same first 4 and last 4 hex as KNOWN
const OTHER = "0xF5965748F828CA5813a5296F70568310cB04702e";
const word = (a: string) => a.slice(2).toLowerCase().padStart(64, "0");

type H = Awaited<ReturnType<typeof boot>>;
async function connected(h: H) {
  const s = h.site("https://app.example");
  const req = s.request("eth_requestAccounts");
  const id = await h.lastRequestId();
  await h.ok({ type: "dappApprove", requestId: id });
  return { s, accounts: (await req).result as string[] };
}

async function reviewErc20(kind: "approve" | "transfer", target: string) {
  const h = await boot();
  await h.setup();
  const rv = await h.ok<any>({ type: "reviewSend", to: KNOWN, amount: "0.000001" });
  await h.ok({ type: "send", reviewId: rv.reviewId });
  const { s, accounts } = await connected(h);
  const sel = kind === "approve" ? "095ea7b3" : "a9059cbb";
  const data = "0x" + sel + word(target) + (1_000_000n).toString(16).padStart(64, "0");
  void s.request("eth_sendTransaction", [{ from: accounts[0], to: USDC, value: "0x0", data }]);
  const id = await h.lastRequestId();
  return h.ok<any>({ type: "dappReviewTx", requestId: id });
}

describe("W3-01: ERC-20 spender/recipient full display and look-alike warning", () => {
  it("warns when the approve spender looks like a known recipient", async () => {
    const rev = await reviewErc20("approve", LOOKALIKE);
    expect(rev.warnings.lookalike).toBe(true);
  }, T);

  it("warns when the transfer recipient looks like a known recipient", async () => {
    const rev = await reviewErc20("transfer", LOOKALIKE);
    expect(rev.warnings.lookalike).toBe(true);
  }, T);

  it("control: a spender that is not a look-alike gets no warning", async () => {
    const rev = await reviewErc20("approve", OTHER);
    expect(rev.warnings.lookalike).toBe(false);
  }, T);

  it("DappApproval renders the ERC-20 spender/recipient with AddressBlock (full 42-char address)", () => {
    const src = readFileSync(resolve(import.meta.dirname, "../src/ui/popup/screens/DappApproval.tsx"), "utf8");
    // E-01: the party now comes from the background's decoded token call (spender, recipient or operator).
    expect(src).toContain('data-testid="dapp-tx-spender"><AddressBlock address={known.party} />');
    const html = renderToStaticMarkup(React.createElement(AddressBlock, { address: LOOKALIKE }));
    const text = html.replace(/<[^>]+>/g, "").replace(/\s+/g, "").toLowerCase();
    expect(text).toContain(LOOKALIKE.toLowerCase());
  });
});
