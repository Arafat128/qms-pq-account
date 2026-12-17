import type { WcAnswer } from "../shared/wcPolicy";

export interface KeyValue { get<T = unknown>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void> }
export interface WcAnswerStore {
  /** The answer already given to this request, or null when it was never answered. */
  get(key: string): Promise<WcAnswer | null>;
  /** Recorded right before signing, so a redelivery during or after the send can't start a second one. */
  markSending(key: string): Promise<void>;
  put(key: string, answer: WcAnswer): Promise<void>;
}

/** Longer than a WalletConnect session can live in PQ Wallet (7 days). */
const KEEP_MS = 8 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 300;
const SESSION_KEY = "wcAnswers";
const LOCAL_KEY = "wcAnswered";

export const ALREADY_SENT: WcAnswer = { error: { code: -32603, message: "PQ Wallet already sent this transaction. Check Activity in PQ Wallet before trying again." } };
export const ALREADY_ANSWERED: WcAnswer = { error: { code: -32603, message: "PQ Wallet already answered this request. Check Activity in PQ Wallet." } };

type Rec<T> = Record<string, { v: T; at: number }>;
const isRec = (x: unknown): x is Rec<unknown> => !!x && typeof x === "object" && !Array.isArray(x);

function prune<T>(r: Rec<T>, now: number): Rec<T> {
  const live = Object.entries(r).filter(([, e]) => e && typeof e.at === "number" && now - e.at < KEEP_MS).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_ENTRIES);
  return Object.fromEntries(live);
}

async function hashKey(key: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("pqw-wc-answer|" + key));
  return Array.from(new Uint8Array(h).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * R5-01: answers to WalletConnect requests, so a request the SDK delivers again (for example after its reply to the app
 * failed and the offscreen page restarted) is answered from here and never approved or sent a second time. Session
 * storage (memory only) keeps the answer itself; local storage keeps only a hash of the request key, so the guard also
 * survives a browser restart without storing history in plaintext.
 */
export function createWcAnswerStore(session: KeyValue, local: KeyValue, now = () => Date.now()): WcAnswerStore {
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };
  const readSession = async () => { const r = await session.get<unknown>(SESSION_KEY); return (isRec(r) ? r : {}) as Rec<WcAnswer | "sending">; };
  const readLocal = async () => { const r = await local.get<unknown>(LOCAL_KEY); return (isRec(r) ? r : {}) as Rec<0 | 1>; };

  async function write(key: string, v: WcAnswer | "sending") {
    await serial(async () => {
      const t = now();
      const s = prune(await readSession(), t);
      s[key] = { v, at: t };
      const l = prune(await readLocal(), t);
      l[await hashKey(key)] = { v: v === "sending" ? 0 : 1, at: t };
      await local.set(LOCAL_KEY, l);
      await session.set(SESSION_KEY, s);
    });
  }

  return {
    async get(key) {
      const s = (await readSession())[key];
      if (s) return s.v === "sending" ? ALREADY_SENT : s.v;
      const l = (await readLocal())[await hashKey(key)];
      if (l) return l.v === 0 ? ALREADY_SENT : ALREADY_ANSWERED;
      return null;
    },
    markSending: (key) => write(key, "sending"),
    put: (key, answer) => write(key, answer),
  };
}
