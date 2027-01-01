// BH-42: E-02 deferred close/disconnect while a send is in flight, when the send then FAILS.
import { describe, expect, it } from "vitest";
import { boot, RECIPIENT } from "./harness";

const T = 120_000, O = "https://app.example";
type H = Awaited<ReturnType<typeof boot>>;
async function connected(h: H) {
  const s = h.site(O);
  const req = s.request("eth_requestAccounts");
  await h.ok({ type: "dappApprove", requestId: await h.lastRequestId() });
  return { s, accounts: (await req).result as string[] };
}
/** Holds the bundler gas estimate (pre-sign) until released. */
function gateEstimate(h: any) {
  const orig = h.net.estimate.bind(h.net);
  let release!: () => void, reached!: () => void;
  const wait = new Promise<void>((r) => { release = r; }), at = new Promise<void>((r) => { reached = r; });
  let first = true;
  h.net.estimate = async (...a: any[]) => { if (first) { first = false; reached(); await wait; } return orig(...a); };
  return { release, at };
}
const TIMEOUT = "timeout";
const within = (p: Promise<unknown>, ms = 1500) => Promise.race([p.then((v) => v, (e) => ({ threw: String(e) })), new Promise((r) => setTimeout(() => r(TIMEOUT), ms))]);

describe("BH-42 E-02: close during an in-flight send that then fails", () => {
  for (const how of ["close", "disconnect"] as const) {
    it(`K7-02 ${how} mid-send, send refused before signing: the site must get an answer`, async () => {
      const h: any = await boot(); await h.setup();
      const { s, accounts } = await connected(h);
      const req = s.request("eth_sendTransaction", [{ from: accounts[0], to: RECIPIENT, value: "0xe8d4a51000" }]);
      const id = await h.lastRequestId();
      const review = await h.ok<any>({ type: "dappReviewTx", requestId: id });
      const g = gateEstimate(h);
      const sending = h.call<any>({ type: "dappSendTx", requestId: id, reviewId: review.reviewId });
      await g.at;
      h.net.maxFee = h.net.maxFee * 3n; // fee rose above the reviewed maximum: refused before signing
      if (how === "close") h.closeWindow(h.windows.next - 1);
      if (how === "disconnect") await h.ok({ type: "disconnectSite", origin: O });
      g.release();
      const sent = await sending;
      const answer = await within(req);
      console.log(how, "send result:", JSON.stringify(sent), "site answer:", JSON.stringify(answer));
      expect(sent.ok).toBe(false);
      expect(answer).not.toBe(TIMEOUT);
    }, T);
  }

  it("control: send refused before signing, window left open: request stays open and can be rejected", async () => {
    const h: any = await boot(); await h.setup();
    const { s, accounts } = await connected(h);
    const req = s.request("eth_sendTransaction", [{ from: accounts[0], to: RECIPIENT, value: "0xe8d4a51000" }]);
    const id = await h.lastRequestId();
    const review = await h.ok<any>({ type: "dappReviewTx", requestId: id });
    h.net.maxFee = h.net.maxFee * 3n;
    const sent = await h.call<any>({ type: "dappSendTx", requestId: id, reviewId: review.reviewId });
    expect(sent.ok).toBe(false);
    await h.ok({ type: "dappReject", requestId: id });
    const answer = await within(req);
    console.log("control site answer:", JSON.stringify(answer));
    expect(answer).not.toBe(TIMEOUT);
  }, T);
});
