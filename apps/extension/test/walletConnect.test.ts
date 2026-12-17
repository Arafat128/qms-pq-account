// WalletConnect against the REAL background over FakeNet: the offscreen page only forwards; proposals and requests use
// the same approval windows and send path as sites, and grants are limited to eip155:19480 + eth_sendTransaction.
import { describe, expect, it } from "vitest";
import { boot, PASS, RECIPIENT } from "./harness";
import { ACCOUNT_ABI } from "@qms-pq/wallet-core";
import { encodeFunctionData } from "../../../packages/wallet-core/node_modules/viem/_esm/index.js";

const T = 120_000;
const TOPIC = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const STEAL = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: ["0x00000000000000000000000000000000000000bb", 5n * 10n ** 14n, "0x"] });
const pendingOf = (p: Promise<any>) => Promise.race([p, new Promise((r) => setTimeout(() => r("pending"), 60))]);
const proposal = (over: Record<string, unknown> = {}) => ({
  wc: "proposal", key: "p:1", id: 1, name: "Demo DEX", url: "https://dex.example", icon: null, description: "",
  verify: { origin: "https://dex.example", validation: "VALID" },
  required: {}, optional: { eip155: { chains: ["eip155:1", "eip155:19480"], methods: ["eth_sendTransaction", "personal_sign"], events: ["accountsChanged"] } },
  ...over,
});
let nextId = 7;
/** A live session for TOPIC, as the offscreen page reports it (requests from unknown sessions are refused). */
const withSession = (h: any) => { h.offscreenDoc.sessions = [{ topic: TOPIC, name: "Demo DEX", url: "https://dex.example", icon: null, expiry: Math.floor(Date.now() / 1000) + 3600 }]; };
const request = (h: any, over: Record<string, unknown> = {}, id = nextId++) => ({
  wc: "request", key: "r:" + TOPIC + ":" + id, topic: TOPIC, id, chainId: "eip155:19480", method: "eth_sendTransaction",
  params: [{ from: h.addr(), to: RECIPIENT, value: "0xe8d4a51000" }], verify: { origin: "https://dex.example", validation: "VALID" },
  name: "Demo DEX", url: "https://dex.example", accounts: ["eip155:19480:" + h.addr()], ...over,
});

describe("WalletConnect: pairing", () => {
  it("validates the link before anything reaches the relay, then opens the offscreen page", async () => {
    const h = await boot(); await h.setup();
    expect((await h.call({ type: "wcPair", uri: "wc:" + TOPIC + "@1?bridge=x&key=" + "b".repeat(64) })).code).toBe("BAD_WC_URI");
    expect(h.offscreenDoc.created).toBe(0);
    expect((await h.call({ type: "wcPair", uri: "https://app.example" })).code).toBe("BAD_REQUEST");
    await h.ok({ type: "wcPair", uri: "wc:" + TOPIC + "@2?relay-protocol=irn&symKey=" + "b".repeat(64) });
    expect(h.offscreenDoc.created).toBe(1);
    expect(h.offscreenDoc.cmds.at(-1)).toMatchObject({ target: "qms-offscreen", cmd: "pair" });
    await h.ok({ type: "lock" });
    expect((await h.call({ type: "wcPair", uri: "wc:" + TOPIC + "@2?relay-protocol=irn&symKey=" + "b".repeat(64) })).code).toBe("LOCKED");
  }, T);

  it("the keep-alive alarm reopens a closed offscreen page only while WalletConnect is in use", async () => {
    const h = await boot(); await h.setup();
    for (const l of h.listeners.alarm) l({ name: "qms-wc-keepalive" });
    await h.settle();
    expect(h.offscreenDoc.created).toBe(0);
    await h.ok({ type: "wcPair", uri: "wc:" + TOPIC + "@2?relay-protocol=irn&symKey=" + "b".repeat(64) });
    h.offscreenDoc.open = false;
    for (const l of h.listeners.alarm) l({ name: "qms-wc-keepalive" });
    await h.settle();
    expect(h.offscreenDoc.created).toBe(2);
    expect(h.offscreenDoc.cmds.at(-1)).toMatchObject({ cmd: "ping" });
    expect(h.alarms.get("qms-wc-keepalive")?.periodInMinutes).toBe(1);
  }, T);
});

describe("WalletConnect: session proposals", () => {
  it("opens the approval window with Verify status and grants only eip155:19480 + eth_sendTransaction", async () => {
    const h = await boot(); await h.setup();
    const answer = h.fromOffscreen(proposal());
    const id = await h.lastRequestId();
    const view = await h.ok<any>({ type: "dappGetRequest", requestId: id });
    expect(view).toMatchObject({ kind: "wc-proposal", source: "walletconnect", origin: "https://dex.example", walletConnect: { name: "Demo DEX", verify: "verified" } });
    expect(await pendingOf(answer)).toBe("pending");
    await h.ok({ type: "dappApprove", requestId: id });
    const d = await answer;
    expect(d.approve).toEqual({ eip155: { chains: ["eip155:19480"], methods: ["eth_sendTransaction"], events: ["accountsChanged", "chainChanged"], accounts: ["eip155:19480:" + (await h.ok<any>({ type: "getAccountView" })).address] } });
  }, T);

  it("rejects chain-only-elsewhere and signing-required proposals without opening a window", async () => {
    const h = await boot(); await h.setup();
    const a = await h.fromOffscreen(proposal({ optional: { eip155: { chains: ["eip155:1"], methods: ["eth_sendTransaction"] } } }));
    expect(a.reject).toMatch(/QMS Testnet 2/);
    const b = await h.fromOffscreen(proposal({ key: "p:2", required: { eip155: { chains: ["eip155:19480"], methods: ["personal_sign"] } } }));
    expect(b.reject).toMatch(/message signing off/);
    expect(h.windows.created).toEqual([]);
  }, T);

  it("a scam domain can't be approved; a domain mismatch needs the explicit confirm; closing rejects", async () => {
    const h = await boot(); await h.setup();
    const scam = h.fromOffscreen(proposal({ verify: { origin: "https://dex.example", validation: "VALID", isScam: true } }));
    const id1 = await h.lastRequestId();
    expect((await h.call({ type: "dappApprove", requestId: id1 })).code).toBe("SCAM_DOMAIN");
    await h.ok({ type: "dappReject", requestId: id1 });
    expect((await scam).reject).toBeTruthy();
    const mm = h.fromOffscreen(proposal({ key: "p:3", verify: { origin: "https://dex.example", validation: "INVALID" } }));
    const id2 = await h.lastRequestId();
    expect((await h.ok<any>({ type: "dappGetRequest", requestId: id2 })).walletConnect.verify).toBe("mismatch");
    expect((await h.call({ type: "dappApprove", requestId: id2 })).code).toBe("VERIFY_MISMATCH");
    await h.ok({ type: "dappApprove", requestId: id2, acceptMismatch: true });
    expect((await mm).approve).toBeTruthy();
    const closed = h.fromOffscreen(proposal({ key: "p:4" }));
    await h.lastRequestId();
    h.closeWindow(h.windows.next - 1);
    expect((await closed).reject).toMatch(/rejected/i);
  }, T);

  it("a proposal the offscreen page sends again (after a worker restart) shares one approval", async () => {
    const h = await boot(); await h.setup();
    const a = h.fromOffscreen(proposal());
    const b = h.fromOffscreen(proposal());
    const id = await h.lastRequestId();
    await h.settle();
    expect(h.windows.created.length).toBe(1);
    await h.ok({ type: "dappReject", requestId: id });
    expect((await a).reject).toBeTruthy();
    expect((await b).reject).toBeTruthy();
  }, T);
});

describe("WalletConnect: transaction requests use the same approval and R5-safe send path", () => {
  it("eth_sendTransaction: approval window, review, send, and the tx hash back to the app", async () => {
    const h = await boot(); await h.setup(); withSession(h);
    const answer = h.fromOffscreen(request(h));
    const id = await h.lastRequestId();
    const view = await h.ok<any>({ type: "dappGetRequest", requestId: id });
    expect(view).toMatchObject({ kind: "tx", source: "walletconnect", origin: "https://dex.example", tx: { to: RECIPIENT, valueWei: "1000000000000" } });
    const review = await h.ok<any>({ type: "dappReviewTx", requestId: id });
    const sent = await h.ok<any>({ type: "dappSendTx", requestId: id, reviewId: review.reviewId });
    expect(sent.status).toBe("included");
    expect(await answer).toEqual({ result: sent.txHash });
  }, T);

  it("signing, other chains and other methods are refused with no window", async () => {
    const h = await boot(); await h.setup(); withSession(h);
    expect((await h.fromOffscreen(request(h, { key: "a", method: "personal_sign", params: ["0x00", h.addr()] }))).error.code).toBe(4200);
    expect((await h.fromOffscreen(request(h, { key: "b", method: "eth_signTypedData_v4" }))).error.code).toBe(4200);
    expect((await h.fromOffscreen(request(h, { key: "c", chainId: "eip155:1" }))).error.code).toBe(4902);
    expect((await h.fromOffscreen(request(h, { key: "d", params: [{ from: RECIPIENT, to: RECIPIENT, value: "0x1" }] }))).error.code).toBe(4100);
    expect(h.windows.created).toEqual([]);
  }, T);

  it("R5: a foreign key use blocks the app's transaction; rejecting answers 4001", async () => {
    const h = await boot(); await h.setup(); withSession(h);
    await h.thief(700, STEAL);
    await h.ok({ type: "lock" });
    await h.ok({ type: "unlock", passphrase: PASS });
    const sentBefore = h.net.sent.length;
    const answer = h.fromOffscreen(request(h));
    const id = await h.lastRequestId();
    const r = await h.call<any>({ type: "dappReviewTx", requestId: id });
    let code = r.ok ? undefined : r.code;
    if (r.ok) code = (await h.call({ type: "dappSendTx", requestId: id, reviewId: r.data.reviewId })).code;
    expect(code).toBe("FOREIGN_SIGNER");
    expect(h.net.sent.length).toBe(sentBefore);
    expect(await pendingOf(answer)).toBe("pending");
    await h.ok({ type: "dappReject", requestId: id });
    expect((await answer).error.code).toBe(4001);
  }, T);

  it("an expired session's request is refused", async () => {
    const h = await boot(); await h.setup();
    await h.fromOffscreen({ wc: "sessions", sessions: [{ topic: TOPIC, name: "Demo DEX", url: "https://dex.example", icon: null, expiry: 1 }] });
    expect((await h.fromOffscreen(request(h))).error.code).toBe(4100);
    expect(h.windows.created).toEqual([]);
  }, T);
});

describe("WalletConnect: sessions list", () => {
  it("lists live sessions with domain and expiry, hides expired ones, and disconnects", async () => {
    const h = await boot(); await h.setup();
    await h.ok({ type: "wcPair", uri: "wc:" + TOPIC + "@2?relay-protocol=irn&symKey=" + "b".repeat(64) });
    const later = Math.floor(Date.now() / 1000) + 3600;
    h.offscreenDoc.sessions = [
      { topic: TOPIC, name: "Demo DEX", url: "https://dex.example/app", icon: null, expiry: later },
      { topic: "c".repeat(64), name: "Old", url: "https://old.example", icon: null, expiry: 5 },
    ];
    const v = await h.ok<any>({ type: "listConnections" });
    expect(v.walletConnect).toEqual([{ topic: TOPIC, name: "Demo DEX", origin: "https://dex.example", icon: null, expiresAt: later * 1000 }]);
    await h.ok({ type: "wcDisconnect", topic: TOPIC });
    expect(h.offscreenDoc.cmds.at(-1)).toMatchObject({ cmd: "disconnect", topic: TOPIC });
    expect((await h.ok<any>({ type: "listConnections" })).walletConnect).toEqual([]);
  }, T);

  it("messages claiming to be the offscreen page from a web page are ignored", async () => {
    const h = await boot(); await h.setup();
    const s = h.site("https://app.example");
    s.send(proposal());
    await h.settle();
    expect(h.windows.created).toEqual([]);
  }, T);
});
