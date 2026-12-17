import { CHAIN_ID } from "./constants";
import { normalizeOrigin } from "./dapp";

/** Built-in Reown (WalletConnect) project ID of PQ Wallet. Public by design: it identifies the app to the relay. */
export const WC_PROJECT_ID = "2de341ab1d507664e35f2000ba32f2c1";
export const WC_CHAIN = "eip155:" + CHAIN_ID;
/** The only method a WalletConnect session is ever granted. Message signing is never granted. */
export const WC_METHODS = ["eth_sendTransaction"] as const;
export const WC_EVENTS = ["accountsChanged", "chainChanged"] as const;
export const WC_ALARM = "qms-wc-keepalive";
export const WC_TARGET = "qms-offscreen";

export type VerifyStatus = "verified" | "mismatch" | "unverified" | "scam";

/**
 * The wc: link inside whatever the owner pasted: the link itself (any surrounding spaces), a URL-encoded copy
 * ("wc%3A…"), or a web or deep link that carries it in a uri= parameter. Anything else is returned trimmed, so
 * parseWcUri explains what is wrong with it.
 */
export function extractWcUri(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let s = raw.trim();
  if (s.length > 4000) return s;
  if (/^wc%3a/i.test(s)) { try { s = decodeURIComponent(s); } catch { return s; } }
  if (!/^wc:/i.test(s)) {
    const m = /[?&]uri=([^&#\s]+)/.exec(s);
    if (m) { try { s = decodeURIComponent(m[1]!); } catch { return s; } }
  }
  return s.trim().replace(/^WC:/, "wc:");
}

/** Checks a pairing link: wc:<64-hex topic>@2?relay-protocol=irn&symKey=<64 hex>[&expiryTimestamp=<unix s>]. */
export function parseWcUri(raw: unknown, nowMs = Date.now()): { ok: true; topic: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "Paste a WalletConnect link that starts with wc:" };
  const uri = raw.trim();
  if (uri.length > 1000) return { ok: false, error: "That link is too long" };
  const m = /^wc:([0-9a-f]{64})@(\d+)\?([^\s#]+)$/.exec(uri);
  if (!m) return { ok: false, error: "Paste a WalletConnect link that starts with wc:" };
  if (m[2] !== "2") return { ok: false, error: "This WalletConnect version isn't supported. Ask the app for a new link." };
  const q = new URLSearchParams(m[3]);
  if (q.get("relay-protocol") !== "irn") return { ok: false, error: "This link uses an unknown relay" };
  if (!/^[0-9a-f]{64}$/.test(q.get("symKey") ?? "")) return { ok: false, error: "This link is incomplete" };
  const exp = q.get("expiryTimestamp");
  if (exp !== null) {
    if (!/^\d{1,12}$/.test(exp)) return { ok: false, error: "This link is malformed" };
    if (Number(exp) * 1000 <= nowMs) return { ok: false, error: "This link expired. Ask the app for a new one." };
  }
  return { ok: true, topic: m[1]! };
}

export interface VerifyInfo { origin?: unknown; validation?: unknown; isScam?: unknown; verifyUrl?: unknown }
export function verifyStatus(v: VerifyInfo | null | undefined): VerifyStatus {
  if (!v || typeof v !== "object") return "unverified";
  if (v.isScam === true) return "scam";
  if (v.validation === "VALID") return "verified";
  if (v.validation === "INVALID") return "mismatch";
  return "unverified";
}

/** The domain shown for an app: Verify's origin when it checked one, else the app's own claimed URL. */
export function wcOrigin(v: VerifyInfo | null | undefined, metadataUrl: unknown): string | null {
  return normalizeOrigin(v?.origin) ?? normalizeOrigin(metadataUrl);
}

export interface ProposalNamespace { chains?: unknown; methods?: unknown; events?: unknown }
type Namespaces = Record<string, ProposalNamespace> | null | undefined;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
/** An optional list field: absent is fine, anything but an array of strings is malformed. */
const wellFormed = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === "string"));
/** Event names an app may ask for: short identifiers only, and at most this many are granted. */
const EVENT_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
export const MAX_WC_EVENTS = 8;
/** The longest a WalletConnect session may live in PQ Wallet, whatever the app asks for (seconds). */
export const WC_MAX_SESSION_SEC = 7 * 24 * 60 * 60;
const chainsOf = (key: string, ns: ProposalNamespace) => (key.includes(":") ? [key] : strings(ns.chains));

export type SessionNamespaces = Record<string, { chains: string[]; methods: string[]; events: string[]; accounts: string[] }>;
export type SessionPlan = { ok: true; namespaces: SessionNamespaces; requestedMethods: string[]; requestedChains: string[] } | { ok: false; reason: "chains" | "methods" | "namespaces"; message: string };

/**
 * What PQ Wallet grants an app: only QMS Testnet 2 and only eth_sendTransaction, never message signing.
 * Refuses a proposal that requires anything else, or that doesn't ask for chain 19480 at all.
 */
export function planSession(required: Namespaces, optional: Namespaces, address: string | null): SessionPlan {
  const req = Object.entries(required ?? {});
  const opt = Object.entries(optional ?? {});
  const allChains = new Set<string>(), allMethods = new Set<string>(), reqEvents = new Set<string>();
  for (const [key, ns] of req) {
    if (!ns || typeof ns !== "object" || !wellFormed(ns.chains) || !wellFormed(ns.methods) || !wellFormed(ns.events)) {
      return { ok: false, reason: "namespaces", message: "This app sent an invalid request" };
    }
    if (key.split(":")[0] !== "eip155") return { ok: false, reason: "namespaces", message: "This app requires a non-EVM network, which PQ Wallet doesn't support" };
    const chains = chainsOf(key, ns);
    if (chains.some((c) => c !== WC_CHAIN)) return { ok: false, reason: "chains", message: "This app requires other networks. PQ Wallet only works on QMS Testnet 2 (chain ID 19480)." };
    const bad = strings(ns.methods).filter((x) => !(WC_METHODS as readonly string[]).includes(x));
    if (bad.length) return { ok: false, reason: "methods", message: "This app requires " + bad.slice(0, 3).join(", ") + ". PQ Wallet keeps message signing off to protect your one-time keys." };
    chains.forEach((c) => allChains.add(c)); strings(ns.methods).forEach((x) => allMethods.add(x)); strings(ns.events).forEach((x) => reqEvents.add(x));
  }
  for (const [key, ns] of opt) {
    if (!ns || typeof ns !== "object" || key.split(":")[0] !== "eip155") continue;
    chainsOf(key, ns).forEach((c) => allChains.add(c)); strings(ns.methods).forEach((x) => allMethods.add(x));
  }
  if (!allChains.has(WC_CHAIN)) return { ok: false, reason: "chains", message: "This app doesn't support QMS Testnet 2 (chain ID 19480)." };
  const extra = [...reqEvents].filter((e) => !(WC_EVENTS as readonly string[]).includes(e));
  if (extra.some((e) => !EVENT_NAME.test(e)) || extra.length > MAX_WC_EVENTS - WC_EVENTS.length) {
    return { ok: false, reason: "namespaces", message: "This app sent an invalid request" };
  }
  const events = [...WC_EVENTS, ...extra];
  return {
    ok: true,
    requestedChains: [...allChains], requestedMethods: [...allMethods],
    namespaces: { eip155: { chains: [WC_CHAIN], methods: [...WC_METHODS], events, accounts: address ? [WC_CHAIN + ":" + address] : [] } },
  };
}

/**
 * R5-08: the wallet's own session expiry. The first expiry seen for a topic is kept (never more than 7 days after it was
 * first seen), so an app that extends its session with wc_sessionExtend can't keep it alive past that.
 * saved: topic → first expiry seen (seconds). Returns the capped expiry per topic and the record to save.
 */
export function capSessionExpiries(active: { topic: string; expiry: number }[], saved: unknown, nowSec: number): { capped: Map<string, number>; next: Record<string, number> } {
  const prev = saved && typeof saved === "object" && !Array.isArray(saved) ? (saved as Record<string, unknown>) : {};
  const next: Record<string, number> = {};
  const capped = new Map<string, number>();
  for (const s of active) {
    const old = prev[s.topic];
    const first = typeof old === "number" && Number.isFinite(old) ? old : Math.min(s.expiry, nowSec + WC_MAX_SESSION_SEC);
    next[s.topic] = first;
    capped.set(s.topic, Math.min(s.expiry, first));
  }
  return { capped, next };
}

/** A session is usable only before its expiry (WalletConnect expiry is in seconds). */
export const sessionLive = (expirySec: unknown, nowMs: number) => typeof expirySec === "number" && Number.isFinite(expirySec) && expirySec * 1000 > nowMs;

/** What the offscreen page forwards for each app request and proposal (the background re-checks all of it). */
export interface WcProposalMsg {
  wc: "proposal"; key: string; id: number; name: string; url: string; icon: string | null; description: string;
  verify: VerifyInfo | null; required: Namespaces; optional: Namespaces;
}
export interface WcRequestMsg {
  wc: "request"; key: string; topic: string; id: number; chainId: string; method: string; params: unknown;
  verify: VerifyInfo | null; name: string; url: string; accounts: string[];
}
export interface WcSessionInfo { topic: string; name: string; url: string; icon: string | null; expiry: number }
export type WcDecision = { approve: SessionNamespaces } | { reject: string };
export type WcAnswer = { result: unknown } | { error: { code: number; message: string } };
