// Offscreen page: keeps the WalletConnect relay connection open while the service worker sleeps. It holds no keys
// and decides nothing: every proposal and request goes to the background, which asks the user in its approval window.
// Undelivered items stay queued here and are sent again until the background answers (it may have restarted).
import { Core } from "@walletconnect/core";
import { WalletKit, type WalletKitTypes } from "@reown/walletkit";
import { getSdkError } from "@walletconnect/utils";
import { WC_PROJECT_ID, WC_TARGET, sessionLive, type WcAnswer, type WcDecision, type WcProposalMsg, type WcRequestMsg, type WcSessionInfo } from "../shared/wcPolicy";

type Kit = Awaited<ReturnType<typeof WalletKit.init>>;
type Item = WcProposalMsg | WcRequestMsg;
const RETRY_MS = 15_000;
const BACKGROUND = chrome.runtime.getURL("background.js");

const queue = new Map<string, { msg: Item; inflight: boolean }>();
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
  queue.set(msg.key, { msg, inflight: false });
  deliver(msg.key);
}

function deliver(key: string) {
  const q = queue.get(key);
  if (!q || q.inflight) return;
  q.inflight = true;
  chrome.runtime.sendMessage(q.msg).then(
    (answer: unknown) => void settle(q.msg, answer).finally(() => queue.delete(key)),
    () => { q.inflight = false; },
  );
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
  await k.respondSessionRequest({ topic: msg.topic, response }).catch(() => undefined);
}

function sessions(k: Kit): WcSessionInfo[] {
  return Object.values(k.getActiveSessions()).map((s) => ({ topic: s.topic, name: str(s.peer.metadata.name, 80), url: str(s.peer.metadata.url), icon: str(s.peer.metadata.icons?.[0]) || null, expiry: s.expiry }));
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
  for (const s of Object.values(k.getActiveSessions())) {
    if (!sessionLive(s.expiry, Date.now())) await k.disconnectSession({ topic: s.topic, reason: getSdkError("USER_DISCONNECTED") }).catch(() => undefined);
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
