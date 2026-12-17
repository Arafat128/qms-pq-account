import { ONLY_QMS, ProviderError, RPC_ERR, SIGNING_DISABLED, SIGN_METHODS, parseDappTx, toProviderError } from "../shared/dapp";
import type { WcInfoView, WcSessionView } from "../shared/messages";
import {
  WC_CHAIN, WC_TARGET, parseWcUri, planSession, sessionLive, verifyStatus, wcOrigin,
  type WcAnswer, type WcDecision, type WcProposalMsg, type WcRequestMsg, type WcSessionInfo,
} from "../shared/wcPolicy";
import { DappUserError, type DappHost } from "./dappHost";
import type { WcAnswerStore } from "./wcAnswers";

export interface WcHostDeps {
  host: DappHost;
  activeAddress(): Promise<string | null>;
  /** Whether WalletConnect was ever paired here (a plaintext flag only: no topics, domains or addresses). */
  getActive(): Promise<boolean>;
  setActive(v: boolean): Promise<void>;
  /** Answers already given to WalletConnect requests (R5-01). */
  answers: WcAnswerStore;
  now?(): number;
}

const OFFSCREEN_PATH = "offscreen.html";
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The session account for chain 19480 ("eip155:19480:0x…"), or null. */
export function sessionAddress(accounts: unknown): string | null {
  for (const a of strs(accounts)) if (a.startsWith(WC_CHAIN + ":") && /^0x[0-9a-fA-F]{40}$/.test(a.slice(WC_CHAIN.length + 1))) return a.slice(WC_CHAIN.length + 1);
  return null;
}

export function wcInfo(m: { name: string; url: string; icon?: string | null; description?: string; verify: WcProposalMsg["verify"] }, chains: string[] = [], methods: string[] = []): WcInfoView {
  const icon = typeof m.icon === "string" && /^https:\/\//.test(m.icon) ? m.icon : null;
  return { name: m.name || "Unnamed app", url: m.url, icon, description: m.description ?? "", verify: verifyStatus(m.verify), chains, methods };
}

/** Checks one WalletConnect request and turns it into a site-style transaction for the shared approval path. */
export function checkWcRequest(m: Pick<WcRequestMsg, "chainId" | "method" | "params" | "accounts">) {
  if (m.chainId !== WC_CHAIN) throw new ProviderError(RPC_ERR.UNKNOWN_CHAIN, ONLY_QMS);
  if (SIGN_METHODS.has(m.method)) throw new ProviderError(RPC_ERR.UNSUPPORTED, SIGNING_DISABLED);
  if (m.method !== "eth_sendTransaction") throw new ProviderError(RPC_ERR.UNSUPPORTED, "PQ Wallet doesn't support " + String(m.method).slice(0, 64));
  const from = sessionAddress(m.accounts);
  if (!from) throw new ProviderError(RPC_ERR.UNAUTHORIZED, "This session has no QMS Testnet 2 account");
  return parseDappTx(m.params, from);
}

export function createWcHost(deps: WcHostDeps) {
  const now = () => deps.now?.() ?? Date.now();
  let sessions: WcSessionInfo[] = [];
  const inflight = new Map<string, Promise<unknown>>();
  let creating: Promise<void> | null = null;

  async function ensureOffscreen(): Promise<void> {
    if (!chrome.offscreen) throw new DappUserError("WC_UNAVAILABLE", "WalletConnect isn't available in this browser");
    const has = typeof chrome.offscreen.hasDocument === "function" ? await chrome.offscreen.hasDocument() : false;
    if (has) return;
    creating ??= chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH, reasons: ["LOCAL_STORAGE" as chrome.offscreen.Reason],
      justification: "Keeps the WalletConnect relay connection and its saved sessions available while the wallet's background sleeps.",
    }).catch((e: unknown) => { if (!/single offscreen/i.test(String((e as Error)?.message ?? e))) throw e; }).finally(() => { creating = null; });
    await creating;
  }

  async function cmd<T extends Record<string, unknown>>(c: Record<string, unknown>): Promise<T> {
    await ensureOffscreen();
    let res: (T & { ok?: boolean; error?: string }) | undefined;
    for (let i = 0; i < 3; i++) {
      res = await chrome.runtime.sendMessage({ ...c, target: WC_TARGET }).catch(() => undefined);
      if (res) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!res || res.ok !== true) throw new DappUserError("WC_ERROR", typeof res?.error === "string" ? res.error.slice(0, 200) : "WalletConnect didn't answer. Try again.");
    return res;
  }

  const once = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const cur = inflight.get(key);
    if (cur) return cur as Promise<T>;
    const p = fn().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };

  async function onProposal(m: WcProposalMsg): Promise<WcDecision> {
    const origin = wcOrigin(m.verify, m.url);
    if (!origin) return { reject: "PQ Wallet couldn't confirm this app's website" };
    const pre = planSession(m.required, m.optional, null);
    if (!pre.ok) return { reject: pre.message };
    const info = wcInfo(m, pre.requestedChains, pre.requestedMethods);
    try {
      const address = (await deps.host.internal.openApproval("wc-proposal", "walletconnect", origin, null, info)) as string;
      const plan = planSession(m.required, m.optional, address);
      if (!plan.ok) return { reject: plan.message };
      await deps.setActive(true);
      return { approve: plan.namespaces };
    } catch (e) {
      return { reject: e instanceof ProviderError ? e.message : "Rejected" };
    }
  }

  /** The live session for a topic; asks the offscreen page when the background (after a restart) doesn't know it yet. */
  async function liveSession(topic: string): Promise<WcSessionInfo | null> {
    let known = sessions.find((s) => s.topic === topic);
    if (!known) {
      try { setSessions((await cmd<{ sessions: WcSessionInfo[] }>({ cmd: "sessions" })).sessions); } catch { /* unknown: refused below */ }
      known = sessions.find((s) => s.topic === topic);
    }
    return known ?? null;
  }

  async function onRequest(m: WcRequestMsg): Promise<WcAnswer> {
    const key = typeof m.topic === "string" && /^[0-9a-f]{64}$/.test(m.topic) && Number.isSafeInteger(m.id) ? m.topic + ":" + m.id : null;
    if (!key) return { error: { code: RPC_ERR.INVALID_REQUEST, message: "Invalid request" } };
    const prior = await deps.answers.get(key).catch(() => undefined);
    // Fail closed: if the record of answered requests can't be read, don't risk sending a request twice.
    if (prior === undefined) return { error: { code: RPC_ERR.INTERNAL, message: "PQ Wallet couldn't check this request. Try again." } };
    if (prior) return prior;
    let answer: WcAnswer;
    try {
      const tx = checkWcRequest(m);
      const origin = wcOrigin(m.verify, m.url);
      if (!origin) throw new ProviderError(RPC_ERR.UNAUTHORIZED, "PQ Wallet couldn't confirm this app's website");
      const known = await liveSession(m.topic);
      if (!known) throw new ProviderError(RPC_ERR.UNAUTHORIZED, "This WalletConnect session isn't connected to PQ Wallet");
      if (!sessionLive(known.expiry, now())) throw new ProviderError(RPC_ERR.UNAUTHORIZED, "This WalletConnect session expired");
      if (verifyStatus(m.verify) === "scam") {
        // R5-02: a domain on the scam list gets no transaction window, and its session ends.
        void disconnect(m.topic).catch(() => undefined);
        throw new ProviderError(RPC_ERR.UNAUTHORIZED, "This app's domain is flagged as a scam, so PQ Wallet disconnected it");
      }
      const hash = await deps.host.internal.sendTransaction(origin, tx, "walletconnect", wcInfo(m, [m.chainId], [m.method]), {
        topic: m.topic,
        beforeSend: () => deps.answers.markSending(key).catch(() => {
          throw new DappUserError("WC_ERROR", "PQ Wallet couldn't record this request, so it didn't send it. Try again.");
        }),
      });
      answer = { result: hash };
    } catch (e) {
      const err = toProviderError(e);
      answer = { error: { code: err.code, message: err.message } };
    }
    await deps.answers.put(key, answer).catch(() => undefined);
    return answer;
  }

  function setSessions(list: unknown) {
    sessions = Array.isArray(list) ? (list as WcSessionInfo[]).filter((s) => s && typeof s.topic === "string" && /^[0-9a-f]{64}$/.test(s.topic)) : [];
    // R5-07: approvals of sessions the app ended, or that expired, end too.
    const live = new Set(sessions.filter((s) => sessionLive(s.expiry, now())).map((s) => s.topic));
    deps.host.internal.cancelTopics((t) => !live.has(t));
  }

  async function disconnect(topic: string): Promise<null> {
    deps.host.internal.cancelTopics((t) => t === topic);
    const r = await cmd<{ sessions: WcSessionInfo[] }>({ cmd: "disconnect", topic });
    setSessions(r.sessions ?? sessions.filter((s) => s.topic !== topic));
    return null;
  }

  return {
    ensureOffscreen,
    /** Messages from the offscreen page (the caller has checked the sender is that page of this extension). */
    onOffscreen(msg: unknown, sendResponse: (r: unknown) => void): boolean {
      const m = msg as { wc?: unknown; key?: unknown } | null;
      if (!m || typeof m !== "object") return false;
      if (m.wc === "sessions") {
        setSessions((msg as { sessions?: unknown }).sessions);
        return false;
      }
      if (typeof m.key !== "string" || m.key.length > 200) return false;
      if (m.wc === "proposal") { void once(m.key, () => onProposal(msg as WcProposalMsg)).then(sendResponse); return true; }
      if (m.wc === "request") { void once(m.key, () => onRequest(msg as WcRequestMsg)).then(sendResponse); return true; }
      return false;
    },
    async pair(uri: string): Promise<null> {
      const p = parseWcUri(uri, now());
      if (!p.ok) throw new DappUserError("BAD_WC_URI", p.error);
      await deps.setActive(true);
      await cmd({ cmd: "pair", uri: uri.trim() });
      return null;
    },
    async list(): Promise<WcSessionView[]> {
      if (!(await deps.getActive())) return [];
      try {
        const r = await cmd<{ sessions?: WcSessionInfo[] }>({ cmd: "sessions" });
        if (r.sessions) setSessions(r.sessions);
      } catch { /* show the last known list */ }
      return sessions.filter((s) => sessionLive(s.expiry, now())).map((s) => ({
        topic: s.topic, name: s.name || "Unnamed app", origin: wcOrigin(null, s.url), icon: typeof s.icon === "string" && /^https:\/\//.test(s.icon) ? s.icon : null, expiresAt: s.expiry * 1000,
      }));
    },
    disconnect,
    /** The active account changed: move every session to it (sites see accountsChanged). */
    async onAccountsChanged() {
      if (!(await deps.getActive().catch(() => false))) return;
      const address = await deps.activeAddress().catch(() => null);
      if (address) await cmd({ cmd: "accounts", address }).catch(() => undefined);
    },
    /** Alarm and worker start: keep the offscreen page (and so the relay connection) open while WalletConnect is in use. */
    async keepAlive() {
      if (!(await deps.getActive().catch(() => false))) return;
      await ensureOffscreen().then(() => cmd({ cmd: "ping" })).catch(() => undefined);
    },
  };
}

export type WcHost = ReturnType<typeof createWcHost>;
