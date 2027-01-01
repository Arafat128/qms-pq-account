// v1.2.1 security fixes, checked against the real background and wallet core over FakeNet:
// E-01 token calls are decoded and unknown calls are marked, E-02 a send in progress is never reported as rejected,
// E-05 nothing is signed above the reviewed fee, E-06 storage is closed to content scripts.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { boot, RECIPIENT } from "./harness";
import { DEFAULT_TOKENS, decodeErc20Call } from "../src/shared/tokens";

const T = 120_000, O = "https://app.example";
const USDC = DEFAULT_TOKENS.find((t) => t.symbol === "USDC")!.address;
const WQMS = DEFAULT_TOKENS.find((t) => t.symbol === "WQMS")!.address;
const SPENDER = "0x00000000000000000000000000000000000000bb";
const w = (a: string | bigint) => (typeof a === "bigint" ? a.toString(16) : a.slice(2).toLowerCase()).padStart(64, "0");
type H = Awaited<ReturnType<typeof boot>>;

async function connected(h: H) {
  const s = h.site(O);
  const req = s.request("eth_requestAccounts");
  await h.ok({ type: "dappApprove", requestId: await h.lastRequestId() });
  return { s, accounts: (await req).result as string[] };
}
async function reviewCall(h: H, s: ReturnType<H["site"]>, to: string, data: string) {
  const req = s.request("eth_sendTransaction", [{ to, data }]);
  const id = await h.lastRequestId();
  const review = await h.call<any>({ type: "dappReviewTx", requestId: id });
  return { req, id, review };
}
/** Holds the bundler send open until released. */
function gate(h: H) {
  const orig = h.net.send.bind(h.net);
  let release!: () => void, reached!: () => void;
  const wait = new Promise<void>((r) => { release = r; }), at = new Promise<void>((r) => { reached = r; });
  h.net.send = async (op: any) => { reached(); await wait; return orig(op); };
  return { release, at };
}

describe("E-01: the approval window is told what a token call does", () => {
  it("decodes transferFrom, increaseAllowance, decreaseAllowance and setApprovalForAll", () => {
    const a = "0x00000000000000000000000000000000000000cc";
    expect(decodeErc20Call("0x23b872dd" + w(a) + w(SPENDER) + w(5n))).toMatchObject({ kind: "transferFrom", from: "0x00000000000000000000000000000000000000cc", amount: 5n });
    expect(decodeErc20Call("0x39509351" + w(SPENDER) + w((1n << 256n) - 1n))).toMatchObject({ kind: "increaseAllowance", unlimited: true });
    expect(decodeErc20Call("0xa457c2d7" + w(SPENDER) + w(5n))).toMatchObject({ kind: "decreaseAllowance", unlimited: false });
    expect(decodeErc20Call("0xa22cb465" + w(SPENDER) + w(1n))).toMatchObject({ kind: "setApprovalForAll", approved: true, unlimited: true });
    expect(decodeErc20Call("0xa22cb465" + w(SPENDER) + w(2n))).toBeNull();
    expect(decodeErc20Call("0x23b872dd" + w(a) + w(SPENDER))).toBeNull();
  });

  it("a WQMS transferFrom names the holder, the recipient and the amount, and gets the look-alike check", async () => {
    const h = await boot(); await h.setup();
    const { s, accounts } = await connected(h);
    const known = "0x52908400098527886E0F7030069857D2E4169EE7";
    const rv = await h.ok<any>({ type: "reviewSend", to: known, amount: "0.000001" });
    await h.ok({ type: "send", reviewId: rv.reviewId });
    const poisoned = "0x5290" + "11".repeat(16) + "9ee7"; // same first and last 4 hex digits as the known recipient
    const r = await reviewCall(h, s, WQMS, "0x23b872dd" + w(accounts[0]!) + w(poisoned) + w(10n ** 18n));
    expect(r.review.ok).toBe(true);
    expect(r.review.data.tokenCall).toMatchObject({ kind: "transferFrom", fromThisAccount: true, amountRaw: (10n ** 18n).toString(), symbol: "WQMS", verified: true });
    expect(r.review.data.tokenCall.party.toLowerCase()).toBe(poisoned.toLowerCase());
    expect(r.review.data.warnings.lookalike).toBe(true);
    await h.ok({ type: "dappReject", requestId: r.id }); await r.req;
  }, T);

  it("an allowance above the balance is shown as unlimited", async () => {
    const h = await boot(); await h.setup();
    const { s } = await connected(h);
    const bal = 1_000_000n;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: any, init?: any) => {
      const body = JSON.parse(String(init?.body ?? "[]"));
      const one = (r: any) => ({ jsonrpc: "2.0", id: r.id, result: String(r.params?.[0]?.data ?? "").startsWith("0x70a08231") ? "0x" + w(bal) : "0x" + w(0n) });
      return { ok: true, status: 200, json: async () => (Array.isArray(body) ? body.map(one) : one(body)) } as any;
    }) as any;
    try {
      const r = await reviewCall(h, s, USDC, "0x095ea7b3" + w(SPENDER) + w(bal * 1000n));
      expect(r.review.data.tokenCall).toMatchObject({ kind: "approve", unlimited: true, balanceRaw: bal.toString(), allowanceRaw: "0" });
      await h.ok({ type: "dappReject", requestId: r.id }); await r.req;
    } finally { globalThis.fetch = orig; }
  }, T);

  it("a call the wallet cannot decode is marked unknown, and a swap selector alone gets no friendly title", async () => {
    const h = await boot(); await h.setup();
    const { s, accounts } = await connected(h);
    const bad = await reviewCall(h, s, USDC, "0x095ea7b3" + w(SPENDER));
    expect(bad.review.data.tokenCall).toEqual({ kind: "unknown", selector: "0x095ea7b3", tokenCallShaped: true });
    await h.ok({ type: "dappReject", requestId: bad.id }); await bad.req;
    const swap = await reviewCall(h, s, SPENDER, "0x38ed1739" + w(1n));
    expect(swap.review.data.tokenCall).toMatchObject({ kind: "unknown", tokenCallShaped: false });
    await h.ok({ type: "dappReject", requestId: swap.id }); await swap.req;
    void accounts;
    const src = readFileSync(resolve(import.meta.dirname, "../src/ui/popup/screens/DappApproval.tsx"), "utf8");
    expect(src).toContain("This wallet can't tell what this call does");
    expect(src).not.toMatch(/actionTitle/);
  }, T);
});

describe("E-02: a send in progress is never reported to the site as rejected", () => {
  for (const how of ["close", "reject", "disconnect"] as const) {
    it(how + " during the send: the site gets the transaction hash", async () => {
      const h = await boot(); await h.setup();
      const { s, accounts } = await connected(h);
      const req = s.request("eth_sendTransaction", [{ from: accounts[0], to: RECIPIENT, value: "0xe8d4a51000" }]);
      const id = await h.lastRequestId();
      const review = await h.ok<any>({ type: "dappReviewTx", requestId: id });
      const g = gate(h);
      const sending = h.call<any>({ type: "dappSendTx", requestId: id, reviewId: review.reviewId });
      await g.at;
      if (how === "close") h.closeWindow(h.windows.next - 1);
      if (how === "reject") expect((await h.call({ type: "dappReject", requestId: id })).code).toBe("SENDING");
      if (how === "disconnect") await h.ok({ type: "disconnectSite", origin: O });
      g.release();
      const sent = await sending;
      const answer = await Promise.race([req, new Promise((r) => setTimeout(() => r({ timeout: true }), 500))]);
      expect(sent.data.status).toBe("included");
      if (how !== "disconnect") expect(answer).toMatchObject({ result: sent.data.txHash });
      else expect((answer as any).error?.code).not.toBe(4001);
    }, T);
  }

  it("WalletConnect: closing the window during the send keeps the real answer for redelivery", async () => {
    const TOPIC = "a".repeat(64);
    const h: any = await boot(); await h.setup();
    h.offscreenDoc.sessions = [{ topic: TOPIC, name: "Demo", url: "https://dex.example", icon: null, expiry: Math.floor(Date.now() / 1000) + 3600 }];
    const msg = { wc: "request", key: "r:" + TOPIC + ":7", topic: TOPIC, id: 7, chainId: "eip155:19480", method: "eth_sendTransaction", params: [{ from: h.addr(), to: RECIPIENT, value: "0xe8d4a51000" }], verify: { origin: "https://dex.example", validation: "VALID" }, name: "Demo", url: "https://dex.example", accounts: ["eip155:19480:" + h.addr()] };
    const ans = h.fromOffscreen(msg);
    const id = await h.lastRequestId();
    const rv = await h.ok({ type: "dappReviewTx", requestId: id });
    const g = gate(h);
    const sending = h.call({ type: "dappSendTx", requestId: id, reviewId: rv.reviewId });
    await g.at;
    h.closeWindow(h.windows.next - 1);
    g.release();
    const sent = await sending;
    expect(await ans).toEqual({ result: sent.data.txHash });
    expect(await h.fromOffscreen(msg)).toEqual({ result: sent.data.txHash });
  }, T);
});

describe("E-05: nothing is signed above the reviewed fee", () => {
  it("a fee that rises after the review is refused with FEE_CHANGED and no key is used; a new review then sends", async () => {
    const h = await boot(); await h.setup();
    const r = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    const before = (await h.ok<any>({ type: "getAccountView" })).leaf.used;
    const fee = h.net.maxFee;
    h.net.maxFee = fee * 3n;
    const sent = await h.call<any>({ type: "send", reviewId: r.reviewId });
    expect(sent.ok).toBe(false);
    expect(sent.code).toBe("FEE_CHANGED");
    expect((await h.ok<any>({ type: "getAccountView" })).leaf.used).toBe(before);
    h.net.maxFee = fee;
    const again = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    expect((await h.ok<any>({ type: "send", reviewId: again.reviewId })).status).toBe("included");
  }, T);

  it("a lower fee than reviewed is still signed", async () => {
    const h = await boot(); await h.setup();
    const r = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    h.net.maxFee = h.net.maxFee / 2n;
    expect((await h.ok<any>({ type: "send", reviewId: r.reviewId })).status).toBe("included");
  }, T);
});

describe("E-06: extension storage is closed to content scripts", () => {
  it("the service worker restricts chrome.storage.local to trusted contexts at start", async () => {
    const src = readFileSync(resolve(import.meta.dirname, "../src/background/index.ts"), "utf8");
    expect(src).toContain('chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })');
    const h = await boot();
    expect((h as any).accessLevel).toBe("TRUSTED_CONTEXTS");
  }, T);
});
void vi;
