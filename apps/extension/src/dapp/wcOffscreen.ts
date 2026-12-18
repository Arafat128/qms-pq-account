// Offscreen page: keeps the WalletConnect relay connection open while the service worker sleeps. It holds no keys
// and decides nothing: every proposal and request goes to the background, which asks the user in its approval window.
// Undelivered items stay queued here and are sent again until the background answers (it may have restarted).
import { Core } from "@walletconnect/core";
import { WalletKit, type WalletKitTypes } from "@reown/walletkit";
import { getSdkError } from "@walletconnect/utils";
import { WC_PROJECT_ID, WC_TARGET, capSessionExpiries, sessionLive, type WcAnswer, type WcDecision, type WcProposalMsg, type WcRequestMsg, type WcSessionInfo } from "../shared/wcPolicy";

type Kit = Awaited<ReturnType<typeof WalletKit.init>>;
type Item = WcProposalMsg | WcRequestMsg;
const RETRY_MS = 15_000;
/** Replies to an app that failed are retried this many times (about 30 minutes), then left to the next restart. */
const MAX_REPLY_TRIES = 120;
const BACKGROUND = chrome.runtime.getURL("background.js");
const EXPIRY_KEY = "pqw:wc-session-expiry";
/** Hosts the SDK contacts that PQ Wallet doesn't use: telemetry (sent even with telemetry off) and WalletConnect Pay. */
const BLOCKED_HOSTS = new Set(["pulse.walletconnect.org", "pulse.walletconnect.com", "api.pay.walletconnect.com"]);
// The extension's offscreen page isn't the website named in the WalletConnect metadata, so the SDK warns that
// metadata.url differs from the page url. That is expected here; hide only that warning and pass every other one on.
const METADATA_URL_WARNING = "The configured WalletConnect 'metadata.url'";
const realWarn = console.warn.bind(console);
console.warn = (...args: unknown[]) => {
  if (typeof args[0] === "string" && args[0].startsWith(METADATA_URL_WARNING) && args[0].includes("differs from the actual page url")) return;
  realWarn(...args);
};

// WC-07: refuse the SDK's telemetry and Pay requests before they leave the browser.
const realFetch = typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;
if (realFetch) globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  let host = "";
  try { host = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).hostname.toLowerCase(); } catch { /* relative or invalid: let fetch decide */ }
  // Answer locally instead of rejecting: the request never leaves the browser, and an SDK call that doesn't handle a
  // rejection can't turn it into an unhandled-rejection error on the extension's errors page.
  if (BLOCKED_HOSTS.has(host)) return Promise.resolve(new Response(null, { status: 403, statusText: "Blocked by PQ Wallet" }));
  return realFetch(input, init);
};

/** answer: the background's decision, kept so a reply that failed is sent again without asking the user twice. */
const queue = new Map<string, { msg: Item; inflight: boolean; answer?: unknown; tries: number }>();
let kit: Kit | null = null;
const ready: Promise<Kit> = (async () => {
  const core = new Core({ projectId: WC_PROJECT_ID, telemetryEnabled: false } as ConstructorParameters<typeof Core>[0]);
  const k = await WalletKit.init({
    core,
    metadata: { name: "PQ Wallet", description: "PQ Wallet: a post-quantum (PQ) smart-account wallet for QMS Testnet 2", url: "https://qms.finance", icons: [] },
  });
  kit = k;
  k.on("session_proposal", onProposal);
  k.on("session_request", onRequest);
  k.on("session_delete", () => void reportSessions());
  k.engine.signClient.events.on("session_extend", () => void expire().then(reportSessions));
  for (const r of k.getPendingSessionRequests()) onRequest(r as unknown as WalletKitTypes.SessionRequest);
  await expire();
  await reportSessions();
  document.documentElement.dataset.wc = "ready";
  return k;
})();
ready.catch(() => { document.documentElement.dataset.wc = "error"; });

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");

function onProposal(p: WalletKitTypes.SessionProposal) {
  const meta = p.params.proposer.metadata;
  enqueue({
    wc: "proposal", key: "p:" + p.id, id: p.id, name: str(meta.name, 80), url: str(meta.url), icon: str(meta.icons?.[0]) || null,
    description: str(meta.description, 300), verify: (p.verifyContext?.verified ?? null) as WcProposalMsg["verify"],
    required: p.params.requiredNamespaces as WcProposalMsg["required"], optional: (p.params.optionalNamespaces ?? null) as WcProposalMsg["optional"],
  });
}

function onRequest(e: WalletKitTypes.SessionRequest) {
  const s = kit?.engine.signClient.session.get(e.topic);
  const peer = s?.peer.metadata;
  const accounts = Object.values(s?.namespaces ?? {}).flatMap((n) => n.accounts);
  enqueue({
    wc: "request", key: "r:" + e.topic + ":" + e.id, topic: e.topic, id: e.id, chainId: e.params.chainId, method: e.params.request.method,
    params: e.params.request.params, verify: (e.verifyContext?.verified ?? null) as WcRequestMsg["verify"], name: str(peer?.name, 80), url: str(peer?.url), accounts,
  });
}

function enqueue(msg: Item) {
  if (queue.has(msg.key)) return;
  queue.set(msg.key, { msg, inflight: false, tries: 0 });
  deliver(msg.key);
}

function deliver(key: string) {
  const q = queue.get(key);
  if (!q || q.inflight) return;
  q.inflight = true;
  if (q.answer !== undefined) { void reply(key, q); return; }
  chrome.runtime.sendMessage(q.msg).then(
    (answer: unknown) => { q.answer = answer ?? null; void reply(key, q); },
    () => { q.inflight = false; },
  );
}

/**
 * R5-01: sends the background's answer to the app. If that fails the item stays queued with its answer and the reply
 * is retried (the SDK keeps the request pending, and the background answers a redelivery from its record).
 */
async function reply(key: string, q: { msg: Item; inflight: boolean; answer?: unknown; tries: number }) {
  const done = await settle(q.msg, q.answer).then(() => true, () => false);
  q.tries += 1;
  if (done || q.tries >= MAX_REPLY_TRIES) queue.delete(key);
  else q.inflight = false;
}

/** Whether the app is still waiting for an answer to this request. */
function stillPending(k: Kit, msg: WcRequestMsg): boolean {
  return k.getPendingSessionRequests().some((r) => r.id === msg.id && r.topic === msg.topic);
}

async function settle(msg: Item, answer: unknown) {
  const k = await ready;
  if (!answer || typeof answer !== "object") return;
  if (msg.wc === "proposal") {
    const d = answer as WcDecision;
    if ("approve" in d) await k.approveSession({ id: msg.id, namespaces: d.approve }).catch(() => undefined);
    else await k.rejectSession({ id: msg.id, reason: { ...getSdkError("USER_REJECTED"), message: str(d.reject, 300) || "Rejected" } }).catch(() => undefined);
    await reportSessions();
    return;
  }
  const a = answer as WcAnswer;
  const response = "result" in a ? { id: msg.id, jsonrpc: "2.0", result: a.result } : { id: msg.id, jsonrpc: "2.0", error: { code: a.error.code, message: str(a.error.message, 300) } };
  try {
    await k.respondSessionRequest({ topic: msg.topic, response });
  } catch (e) {
    if (stillPending(k, msg)) throw e;
  }
}

/** R5-08: session expiries capped at the first expiry this wallet saw (see capSessionExpiries). */
function cappedExpiries(k: Kit): Map<string, number> {
  let saved: unknown = null;
  try { saved = JSON.parse(localStorage.getItem(EXPIRY_KEY) ?? "null"); } catch { /* start over */ }
  const { capped, next } = capSessionExpiries(Object.values(k.getActiveSessions()), saved, Math.floor(Date.now() / 1000));
  try { localStorage.setItem(EXPIRY_KEY, JSON.stringify(next)); } catch { /* capped from current values only */ }
  return capped;
}

function sessions(k: Kit): WcSessionInfo[] {
  const capped = cappedExpiries(k);
  return Object.values(k.getActiveSessions()).map((s) => ({
    topic: s.topic, name: str(s.peer.metadata.name, 80), url: str(s.peer.metadata.url), icon: str(s.peer.metadata.icons?.[0]) || null, expiry: capped.get(s.topic) ?? s.expiry,
  }));
}
async function reportSessions() {
  const k = kit;
  if (!k) return;
  await chrome.runtime.sendMessage({ wc: "sessions", sessions: sessions(k) }).catch(() => undefined);
}
/** Ends sessions past their expiry (they can't be used after it anyway). */
async function expire() {
  const k = kit;
  if (!k) return;
  const capped = cappedExpiries(k);
  for (const s of Object.values(k.getActiveSessions())) {
    if (!sessionLive(capped.get(s.topic) ?? s.expiry, Date.now())) await k.disconnectSession({ topic: s.topic, reason: getSdkError("USER_DISCONNECTED") }).catch(() => undefined);
  }
}

setInterval(() => {
  for (const key of queue.keys()) deliver(key);
  void expire().then(reportSessions);
}, RETRY_MS);

type Cmd = { target: typeof WC_TARGET; cmd: "pair"; uri: string } | { target: typeof WC_TARGET; cmd: "disconnect"; topic: string }
  | { target: typeof WC_TARGET; cmd: "sessions" } | { target: typeof WC_TARGET; cmd: "accounts"; address: string } | { target: typeof WC_TARGET; cmd: "ping" };

async function run(c: Cmd): Promise<unknown> {
  const k = await ready;
  switch (c.cmd) {
    case "ping": return { ok: true };
    case "sessions": await expire(); return { ok: true, sessions: sessions(k) };
    case "pair": await k.pair({ uri: c.uri }); return { ok: true };
    case "disconnect": await k.disconnectSession({ topic: c.topic, reason: getSdkError("USER_DISCONNECTED") }); await reportSessions(); return { ok: true, sessions: sessions(k) };
    case "accounts": {
      for (const s of Object.values(k.getActiveSessions())) {
        const ns = s.namespaces.eip155;
        if (!ns) continue;
        const accounts = ns.chains?.map((ch) => ch + ":" + c.address) ?? [];
        await k.updateSession({ topic: s.topic, namespaces: { ...s.namespaces, eip155: { ...ns, accounts } } }).catch(() => undefined);
        await k.emitSessionEvent({ topic: s.topic, event: { name: "accountsChanged", data: [c.address] }, chainId: ns.chains?.[0] ?? "" }).catch(() => undefined);
      }
      return { ok: true };
    }
  }
}

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || sender.url !== BACKGROUND) return false;
  if (!msg || typeof msg !== "object" || (msg as { target?: unknown }).target !== WC_TARGET) return false;
  run(msg as Cmd).then(sendResponse, (e: unknown) => sendResponse({ ok: false, error: e instanceof Error ? e.message.slice(0, 200) : "WalletConnect error" }));
  return true;
});
