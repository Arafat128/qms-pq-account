// Sites (EIP-1193) against the REAL background and wallet core over FakeNet: the origin comes from the port's
// sender, nothing is granted or sent without an explicit approval call from the wallet's own page, and every R5
// safety refusal still blocks a site's transaction with no way around it.
import { describe, expect, it } from "vitest";
import { boot, PASS, RECIPIENT } from "./harness";
import { ACCOUNT_ABI } from "@qms-pq/wallet-core";
import { encodeFunctionData } from "../../../packages/wallet-core/node_modules/viem/_esm/index.js";

const T = 120_000;
const O = "https://app.example";
type H = Awaited<ReturnType<typeof boot>>;
const STEAL = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: ["0x00000000000000000000000000000000000000bb", 5n * 10n ** 14n, "0x"] });
const leafRecords = (h: H) => { let n = 0; for (const [k, v] of h.local.m) if (String(k).includes("qms-pq/leaf/") && typeof v === "string") n += Object.keys(JSON.parse(v).signed ?? {}).length; return n; };
const pendingOf = (p: Promise<any>) => Promise.race([p.then((r) => r), new Promise((r) => setTimeout(() => r("pending"), 60))]);

async function connected(h: H, origin = O) {
  const s = h.site(origin);
  const req = s.request("eth_requestAccounts");
  const id = await h.lastRequestId();
  await h.ok({ type: "dappApprove", requestId: id });
  const r = await req;
  return { s, accounts: r.result as string[] };
}

describe("sites: connect", () => {
  it("eth_accounts is empty until the user approves; the approval window shows the browser-verified origin", async () => {
    const h = await boot(); await h.setup();
    const s = h.site(O);
    expect((await s.request("eth_accounts")).result).toEqual([]);
    expect((await s.request("eth_chainId")).result).toBe("0x4c18");
    expect((await s.request("net_version")).result).toBe("19480");
    const req = s.request("eth_requestAccounts", [], { origin: "https://claimed.example" });
    const id = await h.lastRequestId();
    expect(h.windows.created[0]).toContain("popup.html?request=" + id);
    const view = await h.ok<any>({ type: "dappGetRequest", requestId: id });
    expect(view).toMatchObject({ kind: "connect", origin: O, source: "site", done: false });
    expect(view.account.address.toLowerCase()).toBe(h.addr().toLowerCase());
    expect(await pendingOf(req)).toBe("pending");
    await h.ok({ type: "dappApprove", requestId: id });
    const r = await req;
    expect(r.result.map((a: string) => a.toLowerCase())).toEqual([h.addr().toLowerCase()]);
    expect((await s.request("eth_accounts")).result).toEqual(r.result);
    const list = await h.ok<any>({ type: "listConnections" });
    expect(list.sites.map((x: any) => x.origin)).toEqual([O]);
    expect(list.sites[0].expiresAt - list.sites[0].connectedAt).toBe(7 * 24 * 3600 * 1000);
    // A second request from the same site needs no window.
    const before = h.windows.created.length;
    expect((await s.request("eth_requestAccounts")).result).toEqual(r.result);
    expect(h.windows.created.length).toBe(before);
    // Another site is not connected.
    expect((await h.site("https://other.example").request("eth_accounts")).result).toEqual([]);
  }, T);

  it("refuses ports from frames, other extensions, plain http or a mismatched url", async () => {
    const h = await boot(); await h.setup();
    for (const over of [{ frameId: 2 }, { id: "someone-else" }, { tab: undefined }]) expect(h.site(O, over).state.disconnected).toBe(true);
    expect(h.site("http://app.example").state.disconnected).toBe(true);
    expect(h.site(O, { url: "https://evil.example/x" }).state.disconnected).toBe(true);
    expect(h.site("http://127.0.0.1:8080").state.disconnected).toBe(false);
  }, T);

  it("closing the window, rejecting or timing out answers 4001 and grants nothing", async () => {
    const h = await boot(); await h.setup();
    const s = h.site(O);
    const a = s.request("eth_requestAccounts");
    await h.lastRequestId();
    h.closeWindow(1);
    expect((await a).error.code).toBe(4001);
    const b = s.request("eth_requestAccounts");
    const id = await h.lastRequestId();
    await h.ok({ type: "dappReject", requestId: id });
    expect((await b).error.code).toBe(4001);
    expect((await h.call({ type: "dappApprove", requestId: id })).code).toBe("REQUEST_GONE");
    expect((await s.request("eth_accounts")).result).toEqual([]);
    expect((await h.ok<any>({ type: "listConnections" })).sites).toEqual([]);
  }, T);

  it("a site can't approve itself: approval messages from a web page are ignored", async () => {
    const h = await boot(); await h.setup();
    const s = h.site(O);
    const req = s.request("eth_requestAccounts");
    const id = await h.lastRequestId();
    s.send({ id: "x1", type: "dappApprove", requestId: id });
    s.send({ id: "x2", method: "dappApprove", params: { requestId: id } });
    expect(await pendingOf(req)).toBe("pending");
    expect((await s.request("dappApprove", [{ requestId: id }])).error.code).toBe(4200);
    await h.ok({ type: "dappReject", requestId: id });
  }, T);
});

describe("sites: signing and transactions", () => {
  it("message signing is refused with 4200 and uses no key", async () => {
    const h = await boot(); await h.setup();
    const { s, accounts } = await connected(h);
    const before = leafRecords(h);
    for (const m of ["personal_sign", "eth_sign", "eth_signTypedData", "eth_signTypedData_v3", "eth_signTypedData_v4"]) {
      const r = await s.request(m, ["0x68656c6c6f", accounts[0]]);
      expect(r.error.code, m).toBe(4200);
      expect(r.error.message).toMatch(/Message signing is turned off/);
    }
    expect(leafRecords(h)).toBe(before);
  }, T);

  it("eth_sendTransaction needs a connected site, then goes through review and the normal send path", async () => {
    const h = await boot(); await h.setup();
    const stranger = h.site("https://stranger.example");
    expect((await stranger.request("eth_sendTransaction", [{ to: RECIPIENT, value: "0x1" }])).error.code).toBe(4100);
    const { s, accounts } = await connected(h);
    expect((await s.request("eth_sendTransaction", [{ from: RECIPIENT, to: RECIPIENT, value: "0x1" }])).error.code).toBe(4100);
    const sentBefore = h.net.sent.length;
    const req = s.request("eth_sendTransaction", [{ from: accounts[0], to: RECIPIENT, value: "0xe8d4a51000" }]);
    const id = await h.lastRequestId();
    const view = await h.ok<any>({ type: "dappGetRequest", requestId: id });
    expect(view).toMatchObject({ kind: "tx", origin: O, tx: { to: RECIPIENT, valueWei: "1000000000000", dataBytes: 0 } });
    expect(h.net.sent.length).toBe(sentBefore);
    const review = await h.ok<any>({ type: "dappReviewTx", requestId: id });
    expect(review.valueWei).toBe("1000000000000");
    // A review made for the Send screen can't be used to answer the site.
    const other = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    expect((await h.call({ type: "dappSendTx", requestId: id, reviewId: other.reviewId })).code).toBe("REVIEW_EXPIRED");
    const sent = await h.ok<any>({ type: "dappSendTx", requestId: id, reviewId: review.reviewId });
    expect(sent.status).toBe("included");
    expect((await req).result).toBe(sent.txHash);
    expect(h.net.sent.length).toBe(sentBefore + 1);
    expect((await h.call({ type: "dappSendTx", requestId: id, reviewId: review.reviewId })).code).toBe("REVIEW_EXPIRED");
  }, T);

  it("R5: a foreign key use blocks a site's transaction; the request stays open until rejected (4001)", async () => {
    const h = await boot(); await h.setup();
    const { s } = await connected(h);
    await h.thief(700, STEAL);
    await h.ok({ type: "lock" });
    await h.ok({ type: "unlock", passphrase: PASS });
    const before = leafRecords(h), sentBefore = h.net.sent.length;
    const req = s.request("eth_sendTransaction", [{ to: RECIPIENT, value: "0x1" }]);
    const id = await h.lastRequestId();
    const r = await h.call<any>({ type: "dappReviewTx", requestId: id });
    let code = r.ok ? undefined : r.code;
    if (r.ok) code = (await h.call({ type: "dappSendTx", requestId: id, reviewId: r.data.reviewId })).code;
    expect(code).toBe("FOREIGN_SIGNER");
    expect((await h.call({ type: "dappSendTx", requestId: id, reviewId: "f".repeat(32), force: true })).code).toBe("BAD_REQUEST");
    expect(leafRecords(h)).toBe(before);
    expect(h.net.sent.length).toBe(sentBefore);
    expect(await pendingOf(req)).toBe("pending");
    await h.ok({ type: "dappReject", requestId: id });
    expect((await req).error.code).toBe(4001);
  }, T);

  it("R5: unattributable key use (LEAF_UNVERIFIED) blocks a site's transaction too", async () => {
    const h = await boot(); await h.setup();
    const { s } = await connected(h);
    h.net.dropNext = 1;
    const p = await h.send();
    await h.net.send(h.net.sent[h.net.sent.length - 1]);
    (h.net as any).landedUserOps = async () => { throw new Error("logs unavailable"); };
    await h.core().reconcilePendingSends(h.account().id);
    const before = leafRecords(h), sentBefore = h.net.sent.length;
    const req = s.request("eth_sendTransaction", [{ to: RECIPIENT, value: "0x1" }]);
    const id = await h.lastRequestId();
    const r = await h.call<any>({ type: "dappReviewTx", requestId: id });
    let code = r.ok ? undefined : r.code;
    if (r.ok) code = (await h.call({ type: "dappSendTx", requestId: id, reviewId: r.data.reviewId })).code;
    expect(code).toBe("LEAF_UNVERIFIED");
    expect(p.data.status).toBe("pending");
    expect(leafRecords(h)).toBe(before);
    expect(h.net.sent.length).toBe(sentBefore);
    h.closeWindow(h.windows.next - 1);
    expect((await req).error.code).toBe(4001);
  }, T);

  it("BACKUP_REQUIRED still applies to a site's transaction", async () => {
    const h = await boot();
    await h.ok({ type: "createVault", passphrase: PASS });
    const { s } = await connected(h);
    const req = s.request("eth_sendTransaction", [{ to: RECIPIENT, value: "0x1" }]);
    const id = await h.lastRequestId();
    expect((await h.call({ type: "dappReviewTx", requestId: id })).code).toBe("BACKUP_REQUIRED");
    await h.ok({ type: "dappReject", requestId: id });
    expect((await req).error.code).toBe(4001);
  }, T);
});

describe("sites: events and disconnect", () => {
  it("disconnect clears access and emits accountsChanged [] and disconnect; lock and unlock emit accountsChanged", async () => {
    const h = await boot(); await h.setup();
    const { s, accounts } = await connected(h);
    expect(s.events("accountsChanged").at(-1)?.data).toEqual(accounts);
    await h.ok({ type: "lock" });
    await h.settle();
    expect(s.events("accountsChanged").at(-1)?.data).toEqual([]);
    expect((await s.request("eth_accounts")).result).toEqual([]);
    await h.ok({ type: "unlock", passphrase: PASS });
    await h.settle();
    expect(s.events("accountsChanged").at(-1)?.data).toEqual(accounts);
    await h.ok({ type: "disconnectSite", origin: O });
    expect(s.events("accountsChanged").at(-1)?.data).toEqual([]);
    expect(s.events("disconnect").length).toBe(1);
    expect((await s.request("eth_accounts")).result).toEqual([]);
    expect((await h.ok<any>({ type: "listConnections" })).sites).toEqual([]);
  }, T);

  it("connected sites are kept in the encrypted vault, not in plaintext storage", async () => {
    const h = await boot(); await h.setup();
    await connected(h);
    for (const [k, v] of h.local.m) expect(String(k) + JSON.stringify(v)).not.toContain("app.example");
    await h.ok({ type: "lock" });
    await h.ok({ type: "unlock", passphrase: PASS });
    expect((await h.ok<any>({ type: "listConnections" })).sites.map((x: any) => x.origin)).toEqual([O]);
    await h.ok({ type: "disconnectAllSites" });
    expect((await h.ok<any>({ type: "listConnections" })).sites).toEqual([]);
  }, T);

  it("hello returns the current accounts so a reconnecting page can catch up", async () => {
    const h = await boot(); await h.setup();
    const { s, accounts } = await connected(h);
    s.send({ hello: true });
    await h.settle();
    expect(s.events("hello").at(-1)?.data).toEqual({ chainId: "0x4c18", accounts });
  }, T);
});


describe("W4-02 / W4-03: locked wallet, connect requests and the connected-site hint", () => {
  const settled = (p: Promise<any>) => Promise.race([p, new Promise((r) => setTimeout(() => r("pending"), 300))]);

  it("W4-02: an unconnected site's eth_requestAccounts while locked opens no approval window and gets 4100", async () => {
    const h = await boot(); await h.setup();
    await h.ok({ type: "lock" });
    const before = h.windows.created.length;
    const r = await settled(h.site("https://stranger.example").request("eth_requestAccounts"));
    await h.settle();
    expect(h.windows.created.length - before).toBe(0);
    expect(r?.error?.code).toBe(4100);
  }, T);

  it("W4-02: a connected site's send while locked still opens its approval window", async () => {
    const h = await boot(); await h.setup();
    await connected(h);
    await h.ok({ type: "lock" });
    const before = h.windows.created.length;
    const p = h.site(O).request("eth_sendTransaction", [{ to: RECIPIENT, value: "0x1" }]);
    await h.settle();
    expect(h.windows.created.length - before).toBe(1);
    void p;
  }, T);

  it("W4-03: after a browser restart a connected site still opens its approval window while locked", async () => {
    const h = await boot(); await h.setup();
    await connected(h);
    const h2 = await boot({ restart: { net: h.net, local: h.local } });
    expect((await h2.ok<any>({ type: "getState" })).locked).toBe(true);
    const before = h2.windows.created.length;
    const p = h2.site(O).request("eth_sendTransaction", [{ to: RECIPIENT, value: "0x1" }]);
    await h2.settle();
    expect(h2.windows.created.length - before).toBe(1);
    void p;
  }, T);

  it("W4-03: after a browser restart an unconnected site is still refused while locked, and the hint holds only salted hashes", async () => {
    const h = await boot(); await h.setup();
    await connected(h);
    const h2 = await boot({ restart: { net: h.net, local: h.local } });
    const before = h2.windows.created.length;
    const r = await settled(h2.site("https://stranger.example").request("eth_requestAccounts"));
    await h2.settle();
    expect(h2.windows.created.length - before).toBe(0);
    expect(r?.error?.code).toBe(4100);
    const hint = h2.local.m.get("dappConnectedHint");
    expect(Array.isArray(hint) && hint.length === 1 && /^[0-9a-f]{64}$/.test(hint[0])).toBe(true);
    for (const [k, v] of h2.local.m) if (k === "dappConnectedHint" || k === "dappConnectedSalt") expect(JSON.stringify(v)).not.toContain("app.example");
    expect(h2.session.m.has("dappConnectedHint")).toBe(false);
  }, T);
});
