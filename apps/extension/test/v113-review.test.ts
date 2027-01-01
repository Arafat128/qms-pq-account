import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { boot, RECIPIENT, PASS } from "./harness";
import { DEFAULT_TOKENS } from "../src/shared/tokens";
import { formatUnits } from "../src/shared/validate";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; vi.restoreAllMocks(); });
const USDC = DEFAULT_TOKENS.find((t) => t.symbol === "USDC")!.address;
const word = (n: bigint | number) => "0x" + BigInt(n).toString(16).padStart(64, "0");

function mockToken(balanceFor: () => bigint, beforeBalance?: () => Promise<void>) {
  globalThis.fetch = (async (url: any, init?: any) => {
    if (String(url).includes("/api/v2/addresses/")) return new Response("[]", { status: 200 });
    const body = JSON.parse(String(init?.body ?? "[]"));
    const isBalance = (r: any) => r.method === "eth_call" && String(r.params?.[0]?.data ?? "").startsWith("0x70a08231");
    const one = async (r: any) => {
      let result = "0x";
      if (isBalance(r)) {
        result = word(balanceFor());
        if (beforeBalance) await beforeBalance();
      }
      return { jsonrpc: "2.0", id: r.id, result };
    };
    const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
    return { ok: true, status: 200, json: async () => out } as any;
  }) as any;
}

it("V13-01 exact long amounts stay within a 360px popup", async () => {
  const css = readFileSync(new URL("../src/ui/styles.css", import.meta.url), "utf8").replace(/@import[^;]+;/g, "");
  const native = formatUnits(12345678901234567890n, 6);
  const token = formatUnits(10n ** 37n + 111111111111111111111111111111111111n, 6, 36);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 600 } });
    await page.route("**/*", (r) => r.abort());
    await page.setContent('<body class="popup"><main class="content"><div class="balance-card"><div class="balance">' + native +
      '<span class="unit">QMS</span></div></div><div class="token-list"><div class="token-row"><span class="token-left"><span class="token-icon" style="width:28px;height:28px"></span><span class="token-meta"><strong class="token-sym">LONG</strong><span class="micro">Long token</span></span></span><span class="token-right"><span class="mono token-bal">' +
      token + '</span><button class="icon-btn sm-btn">x</button></span></div></div><div class="review-amount"><div class="big-amt">' +
      token + '<span class="unit">LONG</span></div></div></main></body>');
    await page.addStyleTag({ content: css });
    const result = await page.evaluate(() => {
      const content = document.querySelector(".content")!;
      const overflow: string[] = [];
      for (const sel of [".balance", ".token-bal", ".big-amt", ".token-right button"]) {
        const el = document.querySelector(sel)!;
        const parent = el.closest(".balance-card, .token-row, .review-amount")!;
        const p = parent.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el);
        const rects = [...range.getClientRects(), el.getBoundingClientRect()];
        if (rects.some((r) => r.left < p.left - 1 || r.right > p.right + 1 || r.left < 0 || r.right > 360)) overflow.push(sel);
      }
      const row = document.querySelector(".token-row")!;
      const bal = document.querySelector(".token-bal")!;
      // Symbol and balance must not overlap.
      const symbol = document.querySelector(".token-sym")!;
      const a = document.createRange(); a.selectNodeContents(symbol);
      const b = document.createRange(); b.selectNodeContents(bal);
      for (const x of a.getClientRects()) for (const y of b.getClientRects()) {
        if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > 1 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 1) overflow.push("overlap");
      }
      return {
        overflow,
        contentOverflow: content.scrollWidth > content.clientWidth + 1 || row.scrollWidth > row.clientWidth + 1,
        native: document.querySelector(".balance")!.firstChild!.textContent,
        token: bal.textContent,
        review: document.querySelector(".big-amt")!.firstChild!.textContent,
      };
    });
    expect(result).toEqual({ overflow: [], contentOverflow: false, native, token, review: token });
  } finally { await browser.close(); }
}, 30_000);

it("V13-02 a token problem does not hide the backup requirement", async () => {
  mockToken(() => 0n);
  const h = await boot();
  await h.ok({ type: "createVault", password: PASS });
  const r = await h.call<any>({ type: "reviewTokenSend", token: USDC, to: RECIPIENT, amount: "1" });
  expect(r).toMatchObject({ ok: false, code: "BACKUP_REQUIRED" });
  expect(h.net.sent.length).toBe(0);
}, 120_000);

it("V13-03 switching accounts during a token review does not mix accounts", async () => {
  mockToken(() => 5_000_000n);
  const h = await boot(); await h.setup();
  const first = (await h.ok<any[]>({ type: "listAccounts" }))[0];
  await h.ok<any>({ type: "createAccount", label: "Second" });
  const second = (await h.ok<any[]>({ type: "listAccounts" })).find((a) => a.id !== first.id);
  await h.ok({ type: "switchAccount", id: first.id });
  let switched = false;
  mockToken(() => switched ? 0n : 5_000_000n, async () => {
    if (!switched) {
      switched = true;
      await h.ok({ type: "switchAccount", id: second.id });
    }
  });
  const sentBefore = h.net.sent.length;
  const r = await h.call<any>({ type: "reviewTokenSend", token: USDC, to: RECIPIENT, amount: "1" });
  expect(switched).toBe(true);
  expect(r).toMatchObject({ ok: false, code: "ACCOUNT_CHANGED" });
  expect(h.net.sent.length).toBe(sentBefore);
}, 120_000);
