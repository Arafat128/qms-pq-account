import { CHAIN_ID_HEX } from "../shared/constants";
import { isNothingSigned } from "@qms-pq/wallet-core";
import {
  APPROVAL_TIMEOUT_MS, MAX_PENDING_APPROVALS, MAX_PENDING_PER_SOURCE, MAX_PENDING_PER_SITE, MAX_PENDING_WC_PROPOSALS, ProviderError, RPC_ERR, grantSite, isPlain, liveSites, rejected, routeDappRequest, selectorOf, senderOrigin, toProviderError,
  type DappContext, type DappTx, type SiteGrant,
} from "../shared/dapp";
import type { ConnectedSiteView, DappRequestView, DappTxView, ReviewView, SentView, WcInfoView } from "../shared/messages";

/** A refusal shown in the wallet's own UI (the background maps it to an { ok: false, code } response). */
export class DappUserError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

export interface DappHostDeps {
  isLocked(): boolean;
  /** The active account, or null while locked. */
  activeAccount(): Promise<{ address: string; label: string } | null>;
  /** Connected sites, from the encrypted vault (only called while unlocked). */
  readSites(): Promise<unknown>;
  writeSites(sites: SiteGrant[]): Promise<void>;
  /** The wallet's own review step for a call (same checks and quote as the Send screen). */
  reviewCall(tx: DappTx): Promise<ReviewView>;
  /** The wallet's own send step: every R5 safety check runs here and a refusal throws. */
  send(reviewId: string): Promise<SentView>;
  rpcUrl(): string;
  now?(): number;
}

type Kind = DappRequestView["kind"];
type Source = DappRequestView["source"];
interface Approval {
  id: string; kind: Kind; source: Source; origin: string; createdAt: number; expiresAt: number;
  tx: DappTx | null; wc: WcInfoView | null; windowId: number | null; timer: ReturnType<typeof setTimeout>;
  promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: ProviderError) => void;
  /** The one review that can be sent: a new review replaces it and a send consumes it. */
  reviewId: string | null;
  /** True from the moment a send starts until it returns, so a second send can't start meanwhile. */
  sending: boolean;
  /** Set once a send was signed: the window stays open to show the result, and closing it rejects nothing. */
  settled: boolean;
  /** Who the per-requester cap counts this against: the site origin, the WalletConnect session topic, or the app's domain. */
  capKey: string;
  /** WalletConnect session of a transaction request: its approvals end when that session ends. */
  topic: string | null;
  /** Runs right before the wallet signs (WalletConnect records the request as answered first). A throw stops the send. */
  beforeSend: (() => Promise<void>) | null;
  /** E-02: the window closed or the site left while the send was in progress; clean up once the result is delivered. */
  closeWhenSent: boolean;
}
export interface ApprovalOptions { topic?: string; beforeSend?: () => Promise<void> }

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const HINT_KEY = "dappConnectedHint";
const HINT_SALT_KEY = "dappConnectedSalt";
const RPC_TIMEOUT_MS = 20_000;

export function txView(tx: DappTx): DappTxView {
  return { from: tx.from, to: tx.to, valueWei: tx.valueWei.toString(), data: tx.data, dataBytes: (tx.data.length - 2) / 2, selector: selectorOf(tx.data) };
}

export function createDappHost(deps: DappHostDeps) {
  const ports = new Map<chrome.runtime.Port, string>();
  const approvals = new Map<string, Approval>();
  let sites: SiteGrant[] | null = null;
  const now = () => deps.now?.() ?? Date.now();

  async function loadSites(): Promise<SiteGrant[] | null> {
    if (deps.isLocked()) { sites = null; return null; }
    if (!sites) sites = liveSites(await deps.readSites().catch(() => []), now());
    sites = liveSites(sites, now());
    await writeHint(sites);
    return sites;
  }
  async function saveSites(next: SiteGrant[]) {
    sites = next;
    await deps.writeSites(next);
    await writeHint(next);
  }

  // R5-05: while locked the site list is sealed in the vault, so a locked wallet keeps only salted hashes of the
  // connected origins in local storage (salted hashes only), so the hint survives a browser restart (W4-03). A site not in it can't open a window.
  let hintWritten: string | null = null;
  async function hintSalt(): Promise<string | null> {
    const area = chrome.storage?.local;
    if (!area) return null;
    const got = (await area.get(HINT_SALT_KEY))[HINT_SALT_KEY];
    if (typeof got === "string" && /^[0-9a-f]{32}$/.test(got)) return got;
    const salt = randomId();
    await area.set({ [HINT_SALT_KEY]: salt });
    return salt;
  }
  async function hintOf(salt: string, origin: string): Promise<string> {
    const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + "|" + origin));
    return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  async function writeHint(list: SiteGrant[]) {
    const key = list.map((s) => s.origin).sort().join(" ");
    if (key === hintWritten) return;
    try {
      const salt = await hintSalt();
      if (!salt) return;
      await chrome.storage.local.set({ [HINT_KEY]: await Promise.all(list.map((s) => hintOf(salt, s.origin))) });
      hintWritten = key;
    } catch { /* the locked check then fails closed */ }
  }
  async function hintHas(origin: string): Promise<boolean> {
    try {
      const salt = await hintSalt();
      if (!salt) return false;
      const list = (await chrome.storage.local.get(HINT_KEY))[HINT_KEY];
      return Array.isArray(list) && list.includes(await hintOf(salt, origin));
    } catch { return false; }
  }
  async function isConnected(origin: string): Promise<boolean | null> {
    const s = await loadSites();
    return s === null ? null : s.some((x) => x.origin === origin);
  }
  async function accountsFor(origin: string): Promise<string[]> {
    if ((await isConnected(origin)) !== true) return [];
    const a = await deps.activeAccount().catch(() => null);
    return a ? [a.address] : [];
  }

  function finish(id: string, outcome: { result: unknown } | { error: ProviderError }, closeWindow = true): boolean {
    const a = approvals.get(id);
    if (!a || a.settled) return false;
    // E-02: once the user pressed Sign & send, the transaction may already be signed, so nothing may answer the site
    // "rejected" any more. The window close, the Reject button, the timer, a disconnect and a WalletConnect session end
    // all wait for the real result, which sendTx then delivers.
    if (a.sending && "error" in outcome) {
      a.closeWhenSent = closeWindow || a.closeWhenSent;
      if (closeWindow) a.windowId = null;
      return false;
    }
    clearTimeout(a.timer);
    if ("error" in outcome) a.reject(outcome.error); else a.resolve(outcome.result);
    if (closeWindow) {
      approvals.delete(id);
      if (a.windowId !== null) void chrome.windows.remove(a.windowId).catch(() => undefined);
    } else {
      a.settled = true;
      // Keep the record briefly so the open window can still show what happened.
      a.timer = setTimeout(() => approvals.delete(id), 60_000);
    }
    return true;
  }

  async function showWindow(a: Approval) {
    try {
      const win = await chrome.windows.create({ url: chrome.runtime.getURL("popup.html") + "?request=" + a.id, type: "popup", width: 380, height: 640, focused: true });
      const wid = win?.id ?? null;
      if (!approvals.has(a.id)) { if (wid !== null) void chrome.windows.remove(wid).catch(() => undefined); return; }
      a.windowId = wid;
    } catch {
      finish(a.id, { error: new ProviderError(RPC_ERR.INTERNAL, "PQ Wallet couldn't open its approval window") });
    }
  }

  /** R5-04: a global cap, a cap per source (sites / WalletConnect), and a small cap per site, session or app. */
  function admit(kind: Kind, source: Source, capKey: string): ProviderError | null {
    const open = [...approvals.values()].filter((x) => !x.settled);
    const busy = new ProviderError(RPC_ERR.LIMIT, "Too many requests are waiting for approval in PQ Wallet");
    if (open.length >= MAX_PENDING_APPROVALS || open.filter((x) => x.source === source).length >= MAX_PENDING_PER_SOURCE) return busy;
    if (kind === "wc-proposal" && open.filter((x) => x.kind === "wc-proposal").length >= MAX_PENDING_WC_PROPOSALS) return busy;
    if (open.filter((x) => x.capKey === capKey).length >= MAX_PENDING_PER_SITE) {
      return new ProviderError(RPC_ERR.PENDING, "A request from this site is already waiting in PQ Wallet. Answer it first.");
    }
    return null;
  }

  function openApproval(kind: Kind, source: Source, origin: string, tx: DappTx | null, wc: WcInfoView | null = null, opts: ApprovalOptions = {}): Promise<unknown> {
    const topic = opts.topic ?? null;
    const capKey = source === "site" ? "site:" + origin : topic ? "wc:" + topic : "wc-app:" + origin;
    const refused = admit(kind, source, capKey);
    if (refused) return Promise.reject(refused);
    const id = randomId();
    let resolve!: (v: unknown) => void, reject!: (e: ProviderError) => void;
    const promise = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
    const createdAt = now();
    const a: Approval = {
      id, kind, source, origin, createdAt, expiresAt: createdAt + APPROVAL_TIMEOUT_MS, tx, wc, windowId: null,
      timer: setTimeout(() => onTimeout(id), APPROVAL_TIMEOUT_MS),
      promise, resolve, reject, reviewId: null, sending: false, settled: false, capKey, topic, beforeSend: opts.beforeSend ?? null, closeWhenSent: false,
    };
    approvals.set(id, a);
    void showWindow(a);
    return promise;
  }

  /** The approval timer. While a send is in progress it waits and checks again instead of rejecting. */
  function onTimeout(id: string) {
    const a = approvals.get(id);
    if (!a || a.settled) return;
    if (a.sending) { a.timer = setTimeout(() => onTimeout(id), 1_000); return; }
    finish(id, { error: rejected("The request timed out.") });
  }

  function onWindowRemoved(windowId: number) {
    for (const a of [...approvals.values()]) {
      if (a.windowId !== windowId) continue;
      if (a.settled) approvals.delete(a.id);
      else if (a.sending) { a.closeWhenSent = true; a.windowId = null; }
      else finish(a.id, { error: rejected() });
    }
  }

  async function requestAccounts(origin: string): Promise<string[]> {
    const acc = await accountsFor(origin);
    if (acc.length) return acc;
    // W4: same locked rule as sendTransaction (R5-05): an unconnected site can't open a connect window while locked.
    if (deps.isLocked() && !(await hintHas(origin))) {
      throw new ProviderError(RPC_ERR.UNAUTHORIZED, "Unlock PQ Wallet and connect this site first");
    }
    const same = [...approvals.values()].find((x) => x.kind === "connect" && x.source === "site" && x.origin === origin && !x.settled);
    return (await (same ? same.promise : openApproval("connect", "site", origin, null))) as string[];
  }

  async function sendTransaction(origin: string, tx: DappTx, source: Source = "site", wc: WcInfoView | null = null, opts: ApprovalOptions = {}): Promise<string> {
    if (source === "site" && deps.isLocked() && !(await hintHas(origin))) {
      throw new ProviderError(RPC_ERR.UNAUTHORIZED, "Unlock PQ Wallet and connect this site first");
    }
    const a = await deps.activeAccount().catch(() => null);
    if (a && tx.from && tx.from.toLowerCase() !== a.address.toLowerCase()) throw new ProviderError(RPC_ERR.UNAUTHORIZED, "from is not the connected account");
    return (await openApproval("tx", source, origin, tx, wc, opts)) as string;
  }

  /** R5-07: ends the open approvals of WalletConnect sessions that were disconnected (by the wallet or the app). */
  function cancelTopics(gone: (topic: string) => boolean) {
    for (const a of [...approvals.values()]) {
      if (a.source === "walletconnect" && a.topic !== null && !a.settled && gone(a.topic)) {
        finish(a.id, { error: new ProviderError(RPC_ERR.UNAUTHORIZED, "This WalletConnect session was disconnected") });
      }
    }
  }

  async function disconnect(origin: string): Promise<void> {
    const s = await loadSites();
    if (s === null) throw new DappUserError("LOCKED", "Your wallet is locked");
    await saveSites(s.filter((x) => x.origin !== origin));
    for (const a of [...approvals.values()]) if (a.source === "site" && a.origin === origin) finish(a.id, { error: new ProviderError(RPC_ERR.UNAUTHORIZED, "This site was disconnected") });
    for (const [port, o] of ports) if (o === origin) { postAccounts(port, []); post(port, { event: "disconnect" }); }
  }

  async function rpc(method: string, params: unknown[]): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(deps.rpcUrl(), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      });
    } catch { throw new ProviderError(RPC_ERR.INTERNAL, "The QMS network couldn't be reached"); }
    const j: unknown = await res.json().catch(() => null);
    if (!isPlain(j)) throw new ProviderError(RPC_ERR.INTERNAL, "The QMS network sent an unreadable reply");
    if (j.error !== undefined && j.error !== null) {
      const e = isPlain(j.error) ? j.error : {};
      const code = typeof e.code === "number" && ((e.code >= -32768 && e.code <= -32000) || e.code === 3) ? e.code : RPC_ERR.INTERNAL;
      throw new ProviderError(code, typeof e.message === "string" ? e.message.slice(0, 300) : "RPC error", e.data);
    }
    return j.result ?? null;
  }

  const ctx: DappContext = {
    connected: isConnected,
    accounts: accountsFor,
    requestAccounts,
    sendTransaction: (origin, tx) => sendTransaction(origin, tx),
    async disconnect(origin) {
      if (deps.isLocked()) throw new ProviderError(RPC_ERR.UNAUTHORIZED, "Unlock PQ Wallet to change site access");
      await disconnect(origin);
    },
    rpc,
  };

  function post(port: chrome.runtime.Port, m: Record<string, unknown>) {
    try { port.postMessage(m); } catch { ports.delete(port); sentAccounts.delete(port); }
  }
  /** The account list each port was last told, so sites that never had access get no lock/unlock/switch events. */
  const sentAccounts = new Map<chrome.runtime.Port, string>();
  function postAccounts(port: chrome.runtime.Port, accounts: string[], event = "accountsChanged") {
    sentAccounts.set(port, JSON.stringify(accounts));
    post(port, event === "hello" ? { event, data: { chainId: CHAIN_ID_HEX, accounts } } : { event, data: accounts });
  }

  function onPort(port: chrome.runtime.Port) {
    const origin = senderOrigin(port.sender, chrome.runtime.id);
    if (!origin) { port.disconnect(); return; }
    ports.set(port, origin);
    let inflight = 0;
    port.onDisconnect.addListener(() => { ports.delete(port); sentAccounts.delete(port); });
    port.onMessage.addListener((msg: unknown) => {
      if (!isPlain(msg)) return;
      if (msg.hello === true) {
        void accountsFor(origin).then((accounts) => postAccounts(port, accounts, "hello"));
        return;
      }
      const id = msg.id;
      if (typeof id !== "string" || id.length === 0 || id.length > 64) return;
      if (inflight >= 64) { post(port, { id, error: { code: RPC_ERR.LIMIT, message: "Too many requests" } }); return; }
      inflight += 1;
      routeDappRequest(ctx, origin, msg.method, msg.params).then(
        (result) => post(port, { id, result: result ?? null }),
        (e) => post(port, { id, error: toProviderError(e) }),
      ).finally(() => { inflight -= 1; });
    });
  }

  async function notifyAccounts() {
    if (!deps.isLocked()) await loadSites().catch(() => null);
    const seen = new Map<string, string[]>();
    for (const [port, origin] of [...ports]) {
      let acc = seen.get(origin);
      if (!acc) { acc = await accountsFor(origin).catch(() => []); seen.set(origin, acc); }
      const last = sentAccounts.get(port);
      if (acc.length === 0 && (last === undefined || last === "[]")) continue;
      if (last === JSON.stringify(acc)) continue;
      postAccounts(port, acc);
    }
  }

  const need = (requestId: string, kind?: Kind): Approval => {
    const a = approvals.get(requestId);
    if (!a || (kind && a.kind !== kind)) throw new DappUserError("REQUEST_GONE", "This request is no longer waiting. Go back to the site and try again.");
    return a;
  };
  const requireUnlocked = () => { if (deps.isLocked()) throw new DappUserError("LOCKED", "Your wallet is locked"); };

  return {
    onPort,
    onWindowRemoved,
    notifyAccounts,
    /** Called when the wallet locks: forget the decrypted site list and tell every site its account is gone. */
    onLock() { sites = null; void notifyAccounts(); },
    /** Hooks for WalletConnect (part 2): its requests use the same approval windows and send path. */
    internal: { openApproval, finish, approvals, sendTransaction, cancelTopics },

    async view(requestId: string): Promise<DappRequestView> {
      const a = need(requestId);
      if (a.kind === "connect" && a.source === "site" && !a.settled && (await isConnected(a.origin)) === true) {
        finish(a.id, { result: await accountsFor(a.origin) });
      }
      const acct = await deps.activeAccount().catch(() => null);
      return {
        requestId: a.id, kind: a.kind, source: a.source, origin: a.origin, createdAt: a.createdAt, expiresAt: a.expiresAt,
        account: acct, tx: a.tx ? txView(a.tx) : null, done: a.settled || !approvals.has(a.id), walletConnect: a.wc,
      };
    },
    async approveConnect(requestId: string, acceptMismatch = false): Promise<null> {
      requireUnlocked();
      const a = need(requestId);
      const acct = await deps.activeAccount();
      if (!acct) throw new DappUserError("LOCKED", "Your wallet is locked");
      if (a.kind === "wc-proposal" && a.wc && !a.settled) {
        // The WalletConnect host builds the session from this address; it grants only chain 19480 and eth_sendTransaction.
        if (a.wc.verify === "scam") throw new DappUserError("SCAM_DOMAIN", "This app's domain is flagged as a scam, so it can't be connected.");
        if (a.wc.verify === "mismatch" && !acceptMismatch) throw new DappUserError("VERIFY_MISMATCH", "This app's domain doesn't match the site it says it is. Confirm the warning to continue.");
        finish(a.id, { result: acct.address });
        return null;
      }
      if (a.kind !== "connect" || a.source !== "site") throw new DappUserError("BAD_REQUEST", "Invalid request");
      await saveSites(grantSite((await loadSites()) ?? [], a.origin, now()));
      finish(a.id, { result: [acct.address] });
      void notifyAccounts();
      return null;
    },
    async reviewTx(requestId: string): Promise<ReviewView> {
      requireUnlocked();
      const a = need(requestId, "tx");
      if (a.settled || !a.tx) throw new DappUserError("REQUEST_GONE", "This request was already answered.");
      if (a.source === "site" && (await isConnected(a.origin)) !== true) {
        finish(a.id, { error: new ProviderError(RPC_ERR.UNAUTHORIZED, "Connect this site to PQ Wallet first") });
        throw new DappUserError("NOT_CONNECTED", "This site isn't connected to your wallet, so the request was refused.");
      }
      const acct = await deps.activeAccount();
      if (a.tx.from && acct && a.tx.from.toLowerCase() !== acct.address.toLowerCase()) {
        throw new DappUserError("ACCOUNT_MISMATCH", "The site asked to send from a different account. Switch to that account in PQ Wallet, or reject this request.");
      }
      if (a.wc?.verify === "scam") {
        finish(a.id, { error: new ProviderError(RPC_ERR.UNAUTHORIZED, "This app's domain is flagged as a scam") });
        throw new DappUserError("SCAM_DOMAIN", "This app's domain is flagged as a scam, so PQ Wallet refused the request.");
      }
      const review = await deps.reviewCall(a.tx);
      // R5-03: only the newest review can be sent.
      a.reviewId = review.reviewId;
      return review;
    },
    async sendTx(requestId: string, reviewId: string, acceptMismatch = false): Promise<SentView> {
      requireUnlocked();
      const a = need(requestId, "tx");
      if (a.settled || a.sending || a.reviewId !== reviewId) throw new DappUserError("REVIEW_EXPIRED", "This review expired. Review the transaction again.");
      // R5-02: WalletConnect Verify is enforced on every transaction, not only when the session was approved.
      if (a.wc?.verify === "scam") throw new DappUserError("SCAM_DOMAIN", "This app's domain is flagged as a scam, so PQ Wallet won't send its transactions.");
      if (a.wc?.verify === "mismatch" && !acceptMismatch) {
        throw new DappUserError("VERIFY_MISMATCH", "This app's domain doesn't match the site it says it is. Confirm the warning to continue.");
      }
      a.reviewId = null;
      a.sending = true;
      let sent: SentView;
      try {
        await a.beforeSend?.();
        // Any safety refusal throws here and leaves the request open: the site gets nothing until the user rejects it.
        sent = await deps.send(reviewId);
      } catch (e) {
        // Nothing was signed and the review was put back: let the same review be sent again.
        if (isNothingSigned(e) && a.reviewId === null && !a.settled) a.reviewId = reviewId;
        // K7-02: a close or disconnect during the send was held back. Clear the in-flight flag first, then deliver
        // the held rejection if the send failed. A window left open keeps the request open so the user can reject it.
        a.sending = false;
        if (a.closeWhenSent && !a.settled) finish(a.id, { error: rejected() });
        throw e;
      } finally { a.sending = false; }
      if (sent.txHash) finish(a.id, { result: sent.txHash }, false);
      else {
        finish(a.id, { error: new ProviderError(RPC_ERR.INTERNAL, "Sent, but not confirmed yet. Check Activity in PQ Wallet before trying again.", { userOpHash: sent.userOpHash }) }, false);
      }
      // E-02: the window was closed (or the site disconnected) during the send: the site already has the real result.
      if (a.closeWhenSent) { approvals.delete(a.id); clearTimeout(a.timer); }
      return sent;
    },
    async reject(requestId: string): Promise<null> {
      const a = approvals.get(requestId);
      // E-02: a send in progress cannot be rejected; the window shows its result.
      if (a?.sending) throw new DappUserError("SENDING", "This transaction is being sent and can no longer be rejected. Check Activity in PQ Wallet.");
      if (a && !a.settled) finish(a.id, { error: rejected() });
      else if (a) { approvals.delete(a.id); if (a.windowId !== null) void chrome.windows.remove(a.windowId).catch(() => undefined); }
      return null;
    },
    async listSites(): Promise<ConnectedSiteView[]> {
      requireUnlocked();
      return ((await loadSites()) ?? []).map((s) => ({ origin: s.origin, connectedAt: s.connectedAt, expiresAt: s.expiresAt }));
    },
    async disconnectSite(origin: string): Promise<null> { requireUnlocked(); await disconnect(origin); return null; },
    async disconnectAllSites(): Promise<null> {
      requireUnlocked();
      for (const s of (await loadSites()) ?? []) await disconnect(s.origin);
      return null;
    },
  };
}

export type DappHost = ReturnType<typeof createDappHost>;
