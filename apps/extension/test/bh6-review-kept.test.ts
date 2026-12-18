// BH-6 I1: when a send fails before anything is signed (for example the bundler answered the estimate with HTTP 500),
// the same review can be sent again; a failure after signing does not put the review back.
import { describe, expect, it } from "vitest";
import { boot, RECIPIENT } from "./harness";


const T = 120_000;
const O = "https://app.example";
const H500 = "eth_estimateUserOperationGas: HTTP 500, Unknown error, could not parse simulate validation result.";
type H = Awaited<ReturnType<typeof boot>>;

let CoreError: any;
async function connected(h: H) {
  const s = h.site(O);
  const req = s.request("eth_requestAccounts");
  const id = await h.lastRequestId();
  await h.ok({ type: "dappApprove", requestId: id });
  await req;
  return s;
}
/** Makes the next n estimates fail with the Alto HTTP 500. */
function failEstimates(h: H, n: number) {
  const real = h.net.estimate.bind(h.net);
  let left = n;
  h.net.estimate = async () => { if (left-- > 0) throw new CoreError("BUNDLER", H500); return real(); };
}

describe("BH-6 I1: review kept only when nothing was signed", () => {
  it("Send screen: a pre-signing estimate failure keeps the review, and sending it again works", async () => {
    const h = await boot(); await h.setup();
  ({ CoreError } = await import("@qms-pq/wallet-core"));
    const review = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    failEstimates(h, 2);
    const failed: any = await h.call({ type: "send", reviewId: review.reviewId });
    expect(failed.ok).toBe(false);
    expect(failed.code).toBe("BUNDLER_ESTIMATE_FAILED");
    expect(failed.error).toMatch(/couldn't estimate this transaction/);
    expect(failed.reviewKept).toBe(true);
    const sent = await h.call<any>({ type: "send", reviewId: review.reviewId });
    expect(sent.ok, JSON.stringify(sent)).toBe(true);
    expect(sent.data.status).toBe("included");
  }, T);

  it("site request: the same review id can be sent again after a pre-signing failure", async () => {
    const h = await boot(); await h.setup();
  ({ CoreError } = await import("@qms-pq/wallet-core"));
    const s = await connected(h);
    const req = s.request("eth_sendTransaction", [{ to: RECIPIENT, value: "0x1" }]);
    const id = await h.lastRequestId();
    const review = await h.ok<any>({ type: "dappReviewTx", requestId: id });
    failEstimates(h, 2);
    const failed: any = await h.call({ type: "dappSendTx", requestId: id, reviewId: review.reviewId });
    expect(failed.ok).toBe(false);
    expect(failed.reviewKept).toBe(true);
    const sent = await h.call<any>({ type: "dappSendTx", requestId: id, reviewId: review.reviewId });
    expect(sent.ok, JSON.stringify(sent)).toBe(true);
    expect((await req).result).toBe(sent.data.txHash);
  }, T);

  it("WalletConnect request: the same review id can be sent again after a pre-signing failure", async () => {
    const h = await boot(); await h.setup();
  ({ CoreError } = await import("@qms-pq/wallet-core"));
    const TOPIC = "a".repeat(64);
    h.offscreenDoc.sessions = [{ topic: TOPIC, name: "Demo DEX", url: "https://dex.example", icon: null, expiry: Math.floor(Date.now() / 1000) + 3600 }];
    const answer = h.fromOffscreen({
      wc: "request", key: "r:" + TOPIC + ":7", topic: TOPIC, id: 7, chainId: "eip155:19480", method: "eth_sendTransaction",
      params: [{ from: h.addr(), to: RECIPIENT, value: "0xe8d4a51000" }], verify: { origin: "https://dex.example", validation: "VALID" },
      name: "Demo DEX", url: "https://dex.example", accounts: ["eip155:19480:" + h.addr()],
    });
    const id = await h.lastRequestId();
    const review = await h.ok<any>({ type: "dappReviewTx", requestId: id });
    failEstimates(h, 2);
    const failed: any = await h.call({ type: "dappSendTx", requestId: id, reviewId: review.reviewId });
    expect(failed.ok).toBe(false);
    expect(failed.reviewKept).toBe(true);
    expect(await Promise.race([answer, new Promise((r) => setTimeout(() => r("pending"), 60))])).toBe("pending");
    const sent = await h.call<any>({ type: "dappSendTx", requestId: id, reviewId: review.reviewId });
    expect(sent.ok, JSON.stringify(sent)).toBe(true);
    expect(await answer).toEqual({ result: sent.data.txHash });
  }, T);

  it("an expired review is not put back", async () => {
    const h = await boot(); await h.setup();
  ({ CoreError } = await import("@qms-pq/wallet-core"));
    const review = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    failEstimates(h, 2);
    const realNow = Date.now;
    Date.now = () => realNow() + 3 * 60_000; // past the 2 min review TTL, before the 5 min auto-lock
    try {
      const failed: any = await h.call({ type: "send", reviewId: review.reviewId });
      expect(failed.ok).toBe(false);
      expect(failed.reviewKept).toBeUndefined();
    } finally { Date.now = realNow; }
  }, T);
});
