// RECHECK5 regressions (R5-01..R5-08 and the fixed Info items). Real background over FakeNet; no network.
import { describe, expect, it, vi } from "vitest";
import { boot, PASS, RECIPIENT } from "./harness";
import { parseRequest } from "../src/shared/messages";
import { normalizeOrigin } from "../src/shared/dapp";
import { capSessionExpiries, planSession, WC_MAX_SESSION_SEC } from "../src/shared/wcPolicy";
import { ALREADY_ANSWERED, ALREADY_SENT, createWcAnswerStore } from "../src/background/wcAnswers";

const T = 120_000;
const O = "https://app.example";
const TOPIC = "a".repeat(64);
type H = Awaited<ReturnType<typeof boot>>;
const pendingOf = (p: Promise<any>) => Promise.race([p, new Promise((r) => setTimeout(() => r("pending"), 80))]);
let nextId = 1000;
const withSession = (h: H, topic = TOPIC) => {
  h.offscreenDoc.sessions = [...h.offscreenDoc.sessions.filter((s: any) => s.topic !== topic), { topic, name: "Demo DEX", url: "https://dex.example", icon: null, expiry: Math.floor(Date.now() / 1000) + 3600 }];
};
const request = (h: H, over: Record<string, unknown> = {}, id = nextId++) => ({
  wc: "request", key: "r:" + TOPIC + ":" + id, topic: TOPIC, id, chainId: "eip155:19480", method: "eth_sendTransaction",
  params: [{ from: h.addr(), to: RECIPIENT, value: "0xe8d4a51000" }], verify: { origin: "https://dex.example", validation: "VALID" },
  name: "Demo DEX", url: "https://dex.example", accounts: ["eip155:19480:" + h.addr()], ...over,
});
const proposal = (i: number) => ({
  wc: "proposal", key: "p:" + i, id: i, name: "App " + i, url: "https://app" + i + ".example", icon: null, description: "",
  verify: { origin: "https://app" + i + ".example", validation: "VALID" }, required: {},
  optional: { eip155: { chains: ["eip155:19480"], methods: ["eth_sendTransaction"], events: ["accountsChanged"] } },
});
async function connected(h: H, origin = O) {
  const s = h.site(origin);
  const req = s.request("eth_requestAccounts");
  await h.ok({ type: "dappApprove", requestId: await h.lastRequestId() });
  return { s, accounts: (await req).result as string[] };
}
async function reviewAndSend(h: H, id: string, extra: Record<string, unknown> = {}) {
  const review = await h.ok<any>({ type: "dappReviewTx", requestId: id });
  return h.call<any>({ type: "dappSendTx", requestId: id, reviewId: review.reviewId, ...extra });
}
function kv() {
  const m = new Map<string, unknown>();
  return { m, get: async (k: string) => structuredClone(m.get(k)) as any, set: async (k: string, v: unknown) => { m.set(k, structuredClone(v)); } };
}

describe("R5-01 an answered WalletConnect request is never approved or sent twice", () => {
  it("a redelivered request (same topic:id) gets the stored answer, with no new window and no second send", async () => {
    const h = await boot(); await h.setup(); withSession(h);
    const sent0 = h.net.sent.length;
    const msg = request(h);
    const a1 = h.fromOffscreen(msg);
    const r1 = await reviewAndSend(h, await h.lastRequestId());
    expect(r1.ok).toBe(true);
    expect(await a1).toEqual({ result: r1.data.txHash });
    const w = h.windows.created.length;
    expect(await h.fromOffscreen({ ...msg })).toEqual({ result: r1.data.txHash });
    await h.settle();
    expect(h.windows.created.length).toBe(w);
    expect(h.net.sent.length - sent0).toBe(1);
  }, T);
  it("a rejected request redelivered after a worker restart is answered from storage, not shown again", async () => {
    const h = await boot(); await h.setup(); withSession(h);
    const msg = request(h);
    const a1 = h.fromOffscreen(msg);
    await h.ok({ type: "dappReject", requestId: await h.lastRequestId() });
    expect((await a1).error.code).toBe(4001);
    const w = h.windows.created.length;
    expect((await h.fromOffscreen({ ...msg })).error.code).toBe(4001);
    expect(h.windows.created.length).toBe(w);
  }, T);
  it("the store: sending marker, stored answer, and a hash-only record that survives a browser restart", async () => {
    const session = kv(), local = kv();
    const s = createWcAnswerStore(session, local);
    expect(await s.get(TOPIC + ":1")).toBeNull();
    await s.markSending(TOPIC + ":1");
    expect(await s.get(TOPIC + ":1")).toEqual(ALREADY_SENT);
    await s.put(TOPIC + ":1", { result: "0xabc" });
    expect(await s.get(TOPIC + ":1")).toEqual({ result: "0xabc" });
    const afterRestart = createWcAnswerStore(kv(), local);
    expect(await afterRestart.get(TOPIC + ":1")).toEqual(ALREADY_ANSWERED);
    expect(JSON.stringify([...local.m.values()])).not.toContain(TOPIC);
    expect(JSON.stringify([...local.m.values()])).not.toContain("0xabc");
  });
  it("fails closed: if the sending marker can't be written, nothing is signed", async () => {
    const h = await boot(); await h.setup(); withSession(h);
    const sent0 = h.net.sent.length;
    const a = h.fromOffscreen(request(h));
    const id = await h.lastRequestId();
    const local = (globalThis as any).chrome.storage.local;
    const realSet = local.set;
    local.set = async () => { throw new Error("quota"); };
    const r = await reviewAndSend(h, id);
    local.set = realSet;
    expect(r.ok).toBe(false);
    expect(r.code).toBe("WC_ERROR");
    expect(h.net.sent.length).toBe(sent0);
    await h.ok({ type: "dappReject", requestId: id }); await a;
  }, T);
});

describe("R5-02 WalletConnect Verify is enforced on transactions", () => {
  it("a scam-flagged request is refused with no window and its session is disconnected", async () => {
    const h = await boot(); await h.setup(); withSession(h);
    const r = await h.fromOffscreen(request(h, { verify: { origin: "https://dex.example", validation: "VALID", isScam: true } }));
    expect(r.error.code).toBe(4100);
    await h.settle();
    expect(h.windows.created).toEqual([]);
    expect(h.offscreenDoc.cmds.some((c: any) => c.cmd === "disconnect" && c.topic === TOPIC)).toBe(true);
  }, T);
  it("a domain mismatch needs the explicit confirm before the send", async () => {
    const h = await boot(); await h.setup(); withSession(h);
    const a = h.fromOffscreen(request(h, { verify: { origin: "https://evil.example", validation: "INVALID" } }));
    const id = await h.lastRequestId();
    const sent0 = h.net.sent.length;
    expect((await reviewAndSend(h, id)).code).toBe("VERIFY_MISMATCH");
    expect(h.net.sent.length).toBe(sent0);
    const ok = await reviewAndSend(h, id, { acceptMismatch: true });
    expect(ok.ok).toBe(true);
    expect((await a).result).toBe(ok.data.txHash);
  }, T);
});

describe("R5-03 one approval gives at most one send", () => {
  it("a newer review voids the older one, and two concurrent sends of the live review give one UserOp", async () => {
    const h = await boot(); await h.setup();
    const { s } = await connected(h);
    const req = s.request("eth_sendTransaction", [{ to: RECIPIENT, value: "0xe8d4a51000" }]);
    const id = await h.lastRequestId();
    const r1 = await h.ok<any>({ type: "dappReviewTx", requestId: id });
    const r2 = await h.ok<any>({ type: "dappReviewTx", requestId: id });
    const sent0 = h.net.sent.length;
    expect((await h.call({ type: "dappSendTx", requestId: id, reviewId: r1.reviewId })).code).toBe("REVIEW_EXPIRED");
    const [a, b] = await Promise.all([
      h.call<any>({ type: "dappSendTx", requestId: id, reviewId: r2.reviewId }),
      h.call<any>({ type: "dappSendTx", requestId: id, reviewId: r2.reviewId }),
    ]);
    expect([a.ok, b.ok].filter(Boolean).length).toBe(1);
    expect(h.net.sent.length - sent0).toBe(1);
    expect(typeof (await req).result).toBe("string");
  }, T);
});

describe("R5-04 one requester can't fill the approval queue", () => {
  it("a site gets at most 2 windows (more get -32002); another site still gets its window", async () => {
    const h = await boot(); await h.setup();
    const { s } = await connected(h, "https://evil.example");
    const before = h.windows.created.length;
    const reqs = Array.from({ length: 6 }, () => s.request("eth_sendTransaction", [{ to: RECIPIENT, value: "0x1" }]));
    for (let i = 0; i < 20; i++) await h.settle();
    expect(h.windows.created.length - before).toBe(2);
    const refused = await Promise.all(reqs.slice(2));
    for (const r of refused) expect(r.error.code).toBe(-32002);
    const good = h.site("https://good.example");
    const g = good.request("eth_requestAccounts");
    await h.lastRequestId();
    expect(await pendingOf(g)).toBe("pending");
  }, T);
  it("WalletConnect proposals are capped at 2 and leave room for websites", async () => {
    const h = await boot(); await h.setup();
    const answers = Array.from({ length: 9 }, (_, i) => h.fromOffscreen(proposal(200 + i)));
    for (let i = 0; i < 20; i++) await h.settle();
    expect(h.windows.created.length).toBe(2);
    expect((await answers[8]).reject).toBeTruthy();
    const s = h.site(O);
    const g = s.request("eth_requestAccounts");
    await h.lastRequestId();
    expect(await pendingOf(g)).toBe("pending");
  }, T);
});

describe("R5-05 a locked wallet opens no windows for sites it isn't connected to", () => {
  it("unconnected: 4100 with no window; connected: the window opens for unlock and review", async () => {
    const h = await boot(); await h.setup();
    const { s } = await connected(h);
    const stranger = h.site("https://stranger.example");
    await h.ok({ type: "lock" });
    const before = h.windows.created.length;
    expect((await stranger.request("eth_sendTransaction", [{ to: RECIPIENT, value: "0x1" }])).error.code).toBe(4100);
    await h.settle();
    expect(h.windows.created.length).toBe(before);
    const p = s.request("eth_sendTransaction", [{ to: RECIPIENT, value: "0x1" }]);
    const id = await h.lastRequestId();
    expect(h.windows.created.length).toBe(before + 1);
    await h.ok({ type: "unlock", passphrase: PASS });
    await h.ok({ type: "dappReject", requestId: id });
    expect((await p).error.code).toBe(4001);
  }, T);
  it("after a disconnect, the locked check refuses that site too", async () => {
    const h = await boot(); await h.setup();
    const { s } = await connected(h);
    await h.ok({ type: "disconnectSite", origin: O });
    await h.ok({ type: "lock" });
    expect((await s.request("eth_sendTransaction", [{ to: RECIPIENT, value: "0x1" }])).error.code).toBe(4100);
  }, T);
});

describe("R5-06 every connected origin can be disconnected", () => {
  it("the disconnect schema uses the connect rule ('_' hosts, IPv6, ports) and still refuses junk", async () => {
    for (const o of ["https://my_app.example.com", "https://[2001:db8::1]", "http://localhost:3000", "https://xn--80ak6aa92e.com"]) {
      expect(normalizeOrigin(o)).toBe(o);
      expect(parseRequest({ type: "disconnectSite", origin: o })).not.toBeNull();
    }
    for (const o of ["https://a.example/", "http://a.example", "javascript:alert(1)", "https://u:p@a.example", "", 5]) {
      expect(parseRequest({ type: "disconnectSite", origin: o })).toBeNull();
    }
  });
  it("a site with '_' in its host is disconnected with Disconnect", async () => {
    const h = await boot(); await h.setup();
    const U = "https://my_app.example.com";
    const { s, accounts } = await connected(h, U);
    expect(accounts.length).toBe(1);
    await h.ok({ type: "disconnectSite", origin: U });
    expect((await s.request("eth_accounts")).result).toEqual([]);
  }, T);
});

describe("R5-07 ending a WalletConnect session ends its open approvals", () => {
  it("wallet-side disconnect: the app gets 4100 and the approval can't be sent", async () => {
    const h = await boot(); await h.setup();
    await h.ok({ type: "wcPair", uri: "wc:" + TOPIC + "@2?relay-protocol=irn&symKey=" + "b".repeat(64) });
    withSession(h);
    const a = h.fromOffscreen(request(h));
    const id = await h.lastRequestId();
    const review = await h.ok<any>({ type: "dappReviewTx", requestId: id });
    await h.ok({ type: "wcDisconnect", topic: TOPIC });
    expect((await a).error.code).toBe(4100);
    const sent0 = h.net.sent.length;
    expect((await h.call({ type: "dappSendTx", requestId: id, reviewId: review.reviewId })).code).toBe("REQUEST_GONE");
    expect(h.net.sent.length).toBe(sent0);
  }, T);
  it("app-side session_delete (sessions report without the topic) ends the approval", async () => {
    const h = await boot(); await h.setup(); withSession(h);
    const a = h.fromOffscreen(request(h));
    await h.lastRequestId();
    await h.fromOffscreen({ wc: "sessions", sessions: [] });
    expect((await a).error.code).toBe(4100);
  }, T);
  it("a request from a session the wallet doesn't have is refused with no window", async () => {
    const h = await boot(); await h.setup();
    expect((await h.fromOffscreen(request(h))).error.code).toBe(4100);
    expect(h.windows.created).toEqual([]);
  }, T);
});

describe("R5-08 an app can't extend its session past the wallet's cap", () => {
  it("the first expiry seen is kept; a later wc_sessionExtend doesn't move it", () => {
    const now = 1_800_000_000;
    const first = capSessionExpiries([{ topic: TOPIC, expiry: now + WC_MAX_SESSION_SEC }], null, now);
    expect(first.capped.get(TOPIC)).toBe(now + WC_MAX_SESSION_SEC);
    const later = now + 6 * 86400;
    const extended = capSessionExpiries([{ topic: TOPIC, expiry: later + WC_MAX_SESSION_SEC }], first.next, later);
    expect(extended.capped.get(TOPIC)).toBe(now + WC_MAX_SESSION_SEC);
    const unseen = capSessionExpiries([{ topic: "b".repeat(64), expiry: now + 365 * 86400 }], extended.next, now);
    expect(unseen.capped.get("b".repeat(64))).toBe(now + WC_MAX_SESSION_SEC);
    expect(Object.keys(unseen.next)).toEqual(["b".repeat(64)]);
  });
});

describe("Info: events, namespaces and the content bridge", () => {
  it("R5A-06: sites that were never connected get no accountsChanged on lock/unlock", async () => {
    const h = await boot(); await h.setup();
    const { s } = await connected(h);
    const stranger = h.site("https://stranger.example");
    await h.settle();
    const n0 = s.events("accountsChanged").length;
    await h.ok({ type: "lock" }); await h.settle();
    await h.ok({ type: "unlock", passphrase: PASS }); await h.settle();
    expect(stranger.events("accountsChanged")).toEqual([]);
    expect(s.events("accountsChanged").length - n0).toBe(2);
  }, T);
  it("WC-06: malformed required namespaces are refused and events are bounded", () => {
    const A = "0x00000000000000000000000000000000000000a1";
    expect(planSession({ eip155: { chains: "eip155:1" as any, methods: "personal_sign" as any } }, { eip155: { chains: ["eip155:19480"] } }, A).ok).toBe(false);
    expect(planSession({ eip155: { chains: ["eip155:19480"], events: Array.from({ length: 5000 }, (_, i) => "e" + i) } }, null, A).ok).toBe(false);
    expect(planSession({ eip155: { chains: ["eip155:19480"], events: ["<img src=x>"] } }, null, A).ok).toBe(false);
    const ok = planSession({ eip155: { chains: ["eip155:19480"], methods: ["eth_sendTransaction"], events: ["accountsChanged", "message"] } }, null, A);
    expect(ok.ok && ok.namespaces.eip155!.events).toEqual(["accountsChanged", "chainChanged", "message"]);
  });
  it("R5A-05: a request the port can't carry is refused without opening a new port", async () => {
    vi.resetModules();
    const winL: ((e: any) => void)[] = [];
    const toPage: any[] = [];
    const ports: { disconnected: boolean }[] = [];
    const win: any = { addEventListener: (ty: string, f: any) => { if (ty === "message") winL.push(f); }, postMessage: (m: any) => { toPage.push(m); } };
    const saved = { window: (globalThis as any).window, location: (globalThis as any).location, chrome: (globalThis as any).chrome };
    (globalThis as any).window = win;
    (globalThis as any).location = { origin: "https://evil.example" };
    (globalThis as any).chrome = { runtime: { lastError: undefined, connect: () => {
      const rec = { disconnected: false };
      ports.push(rec);
      return { postMessage: (m: any) => { JSON.stringify(m); }, disconnect: () => { rec.disconnected = true; }, onMessage: { addListener: () => undefined }, onDisconnect: { addListener: () => undefined } };
    } } };
    try {
      await import("../src/dapp/content.ts");
      const fromPage = (d: any) => { for (const f of winL) f({ source: win, origin: "https://evil.example", data: d }); };
      fromPage({ target: "qms-wallet:content", id: "ok1", method: "eth_chainId", params: [] });
      for (let i = 0; i < 200; i++) fromPage({ target: "qms-wallet:content", id: "b" + i, method: "eth_chainId", params: [1n] });
      expect(ports.length).toBe(1);
      expect(toPage.filter((m) => m.error?.code === -32602).length).toBe(200);
    } finally { Object.assign(globalThis, saved); }
  });
});
