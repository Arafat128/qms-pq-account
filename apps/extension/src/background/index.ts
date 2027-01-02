import { mapUnexpectedError, safeErrorLog } from "../shared/unexpectedErrors";
import { CoreError, createChainReader, createWalletCore, type AccountStatus, type Hex, type LeafStatus, type WalletCore } from "../core";
import type { PendingReconcileReport } from "@qms-pq/wallet-core";
import { checkBundler, fetchAccountBalances, fetchChainId, fetchSwapQuote, fetchTokenBalances, fetchTokenMeta } from "../core/chain";
import { BalanceCache, chromeSessionBalanceStore } from "./balanceCache";
import { DEFAULT_TOKENS, MAX_CUSTOM_TOKENS, TOKEN_CALL_SELECTORS, cleanTokenText, decodeErc20Call, encodeTransfer, isAllowanceCall, isUnverifiedToken, parseTokenAmount, type TokenInfo } from "../shared/tokens";
import {
  computeMinOut,
  encodeApprove,
  encodeSwapExactTokensForTokens,
  findSwapToken,
  formatSwapActivityLabel,
  formatSwapRate,
  needsApproval,
  QWAP_ROUTER_ADDRESS,
  SWAP_DEADLINE_SECONDS,
  priceImpactBps,
  referenceAmount,
} from "../shared/swap";
import { classifyCalldata, classifyFromLogs, type ReceiptLogLike } from "../shared/txClassify";
import { ENTRYPOINT_V07, attributeLeaves, isNothingSigned, type LandedUserOp } from "@qms-pq/wallet-core";
import { AUTO_LOCK_OPTIONS, CHAIN_ID, DEFAULT_AUTO_LOCK_MINUTES, EXPLORER_URL, DEFAULT_BUNDLER_URL, DEFAULT_RPC_URL, KDF_PORT, MAX_ACCOUNTS, MAX_DAILY_LIMIT_WEI, REVIEW_TTL_MS } from "../shared/constants";
import { describeCoreError } from "../shared/coreErrors";
import {
  MAX_EXTRA_URLS, parseRequest, urgencyOf, type ActivityItem, type GasCapsView, type RecoveryView, type PendingCheckView, type LeafView, type Request, type RotationStepView, type Response, type ResponseMap, type SettingsView, type StateView, type StatusView, type ReviewView, type TokenBalanceView, type TokenCallView,
} from "../shared/messages";
import { isAcceptablePassword } from "../shared/passphrase";
import { formatUnits, isLookalike, parseAmount, validateAddress, validateServiceUrl, validateTokenAddress } from "../shared/validate";
import { classifyPrefund } from "./funds";
import { badgeFor, fromPersisted, relabel, toPersisted, type WatchSnapshot } from "./watchPersist";
import { ChromeStorageAdapter } from "./storageAdapter";
import { createDeferredKeys, openDeferred, sealDeferred, type DeferredKeys, type SealedDeferred } from "./deferredActivity";
import { createDappHost, DappUserError } from "./dappHost";
import { ScanRpc, emptyIncoming, scanIncoming, type IncomingItem, type IncomingState } from "./incoming";
import { createWcHost } from "./wcHost";
import { createWcAnswerStore } from "./wcAnswers";
import { WC_ALARM } from "../shared/wcPolicy";
import { DAPP_PORT, type SiteGrant } from "../shared/dapp";
import { createWatchChain, withLeaves } from "../core/watchChain";
import { DeadlineError, deadlines, withDeadline } from "./deadlines";
import { readSignedLeaves } from "./signedLeaves";
import {
  acknowledgeBurn, alertKey, chainKeyIdMissing, evaluateAccount, isForeignPending, isHalfPending, evaluateLocked, formatDuration, noteFailure, timeLeft,
  type AccountWatch, type ForeignSeen, type LocalAccount, type SecurityAlert, type SignedLeaves, type WatchAccountState, type WatchChainState, type WatchState,
} from "./watch";

/** See chainKeyIdMissing in watch.ts: only a zero chain key identifier lets a leaf record stand in for keyHeld. */
async function chainKeyUnidentified(chain: WatchAccountState | null): Promise<boolean> {
  return chainKeyIdMissing(chain) && (await readSignedLeaves(chain?.root)).known;
}

class UserError extends Error {
  /** Still-running exclusive() work after a run-deadline TIMEOUT. Callers record Activity if it later succeeds. */
  late?: Promise<unknown>;
  constructor(public readonly code: string, message: string) { super(message); }
}

function timeoutMessage(label: string): string {
  if (label === "sending a transaction") {
    return "Sending a transaction timed out. The transaction may still land. Check Activity before retrying.";
  }
  return label + " timed out. Check the wallet state before retrying.";
}

interface TimeoutContext {
  id: string;
  tracker?: ReturnType<typeof core.beginSubmissionTracking>;
  accountId?: string;
  address?: string | null;
  deferredKey?: JsonWebKey | null;
  recipient?: string | null;
  item?: ActivityItem;
  receiptBy?: number;
  lastReason?: string;
}
const timeoutContexts = new WeakMap<object, TimeoutContext>();
let timeoutContext: TimeoutContext | undefined;
const runningLate = new Set<string>();
async function inTimeoutContext<T>(ctx: TimeoutContext | undefined, fn: () => T | Promise<T>): Promise<T> {
  const previous = timeoutContext;
  timeoutContext = ctx;
  try { return await fn(); } finally { timeoutContext = previous; }
}

function timeoutError(label: string, work: Promise<unknown>, tracker?: TimeoutContext["tracker"]): UserError {
  const err = new UserError("TIMEOUT", timeoutMessage(label));
  err.late = work;
  const id = crypto.randomUUID();
  timeoutContexts.set(work, { id, tracker });
  runningLate.add(id);
  void work.then(() => runningLate.delete(id), () => runningLate.delete(id));
  return err;
}

function lateWork(e: unknown): Promise<unknown> | undefined {
  return e !== null && typeof e === "object" ? (e as { late?: Promise<unknown> }).late : undefined;
}

// Plaintext metadata holds no addresses, labels, amounts or history (QMS-05): those live in the encrypted vault or its sidecar.
interface Meta { backupDone: boolean; backupAt: number | null; activeAccountId: string | null; restoredAt: number | null }
interface Guard { fails: number; retryAt: number }
interface SendParams { accountId: string; to: Hex; valueWei: bigint; data: Hex }
interface PendingReview { params: SendParams; expiresAt: number; /** E-05: the reviewed fee ceiling, passed to the core at signing. */ maxFeePerGasWei: string; maxPriorityFeePerGasWei: string; insufficient: boolean; fundsProblem: "insufficient" | "unavailable" | null; recipient?: string; tokenProblem?: string | null; tokenCheck?: { address: string; amount: bigint; symbol: string } }

const DEFAULT_SETTINGS: SettingsView = { autoLockMinutes: DEFAULT_AUTO_LOCK_MINUTES, rpcUrl: DEFAULT_RPC_URL, bundlerUrl: DEFAULT_BUNDLER_URL, watchAfterRestart: true, rpcFallbackUrls: [], bundlerUrls: [] };
const EMPTY_META: Meta = { backupDone: false, backupAt: null, activeAccountId: null, restoredAt: null };
const ACTIVITY_LIMIT = 200;
const FIRST_ACCOUNT_LABEL = "Main";

const ext = new ChromeStorageAdapter(chrome.storage.local, "ext:");
// E-06: content scripts share the extension's storage by default. Only the wallet's own pages and worker may read or
// write it, so a compromised web page process cannot copy the vault or change settings. Session storage already is.
void chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => undefined);
let settings: SettingsView = { ...DEFAULT_SETTINGS };
const network = () => ({ chainId: CHAIN_ID, rpcUrl: settings.rpcUrl, bundlerUrl: settings.bundlerUrl, rpcFallbackUrls: settings.rpcFallbackUrls, bundlerUrls: settings.bundlerUrls });

// Argon2id runs in 25 ms slices inside this worker; the UI polls getState and shows this progress.
const kdf = { fraction: 1, at: 0 };
const kdfPorts = new Set<chrome.runtime.Port>();
let kdfPostedAt = 0;
const onKdfProgress = (f: number) => {
  kdf.fraction = f; kdf.at = Date.now();
  if (f < 1 && kdf.at - kdfPostedAt < 100) return;
  kdfPostedAt = kdf.at;
  for (const p of kdfPorts) { try { p.postMessage({ kdf: f }); } catch { kdfPorts.delete(p); } }
};
chrome.runtime.onConnect.addListener((port) => {
  // Sites reach the wallet only through this port, from the content-script bridge; dapp.onPort checks the sender.
  if (port.name === DAPP_PORT) { dapp.onPort(port); return; }
  if (port.name !== KDF_PORT || !port.sender || !isTrustedSender(port.sender)) { port.disconnect(); return; }
  kdfPorts.add(port);
  port.onDisconnect.addListener(() => kdfPorts.delete(port));
});
const kdfProgress = () => (kdf.fraction < 1 && Date.now() - kdf.at < 3000 ? Math.max(0, Math.min(1, kdf.fraction)) : null);

const deps = { storage: new ChromeStorageAdapter(chrome.storage.local, "core:"), network, onKdfProgress };
const core = createWalletCore(deps);
const chain = createChainReader(deps);
const watchChain = createWatchChain(network);
interface PendingSwapReview {
  accountId: string;
  from: string;
  opReviewId: string;
  needsApproval: boolean;
  tokenIn: TokenInfo;
  tokenOut: TokenInfo;
  amountIn: bigint;
  amountOut: bigint;
  minOut: bigint;
  path: string[];
  expiresAt: number;
  insufficient: boolean;
  tokenProblem: string | null;
  fundsProblem: "insufficient" | "unavailable" | null;
  /** E-05: the total maximum fee shown for the swap, and the part of it the approval step may use. */
  feeWei: bigint;
  approveFeeWei: bigint;
  priceImpactBps: number | null;
}
const reviews = new Map<string, PendingReview>();
const swapReviews = new Map<string, PendingSwapReview>();
const balanceCache = new BalanceCache(chromeSessionBalanceStore());
const inFlightAccountView = new Map<string, Promise<ResponseMap["getAccountView"]>>();

const EXTENSION_ORIGIN = new URL(chrome.runtime.getURL("")).origin;
const UI_PAGES = ["popup.html", "onboarding.html"].map((p) => chrome.runtime.getURL(p));

function isTrustedSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id || typeof sender.url !== "string") return false;
  if (sender.origin !== undefined && sender.origin !== EXTENSION_ORIGIN) return false;
  const page = sender.url.split(/[?#]/)[0];
  return UI_PAGES.includes(page ?? "");
}


const LEGACY_LOCAL_BUNDLER_URL = "http://127.0.0.1:4337";
type StoredSettings = Partial<SettingsView> & { bundlerUrlCustom?: boolean };
let bundlerUrlCustom = false;

/** Stored settings are re-checked on load: anything malformed falls back to the default (fails closed). */
function sanitizeSettings(saved: StoredSettings): SettingsView {
  const one = (v: unknown, d: string) => (typeof v === "string" && validateServiceUrl(v).ok ? (validateServiceUrl(v) as { url: string }).url : d);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((u): u is string => typeof u === "string" && validateServiceUrl(u).ok).slice(0, MAX_EXTRA_URLS) : []);
  const rawBundler = one(saved.bundlerUrl, DEFAULT_BUNDLER_URL);
  // Migrate old default local bundler URL to the public bundler unless the user explicitly saved localhost in Settings.
  bundlerUrlCustom = saved.bundlerUrlCustom === true && rawBundler === LEGACY_LOCAL_BUNDLER_URL;
  const bundlerUrl = rawBundler === LEGACY_LOCAL_BUNDLER_URL && !bundlerUrlCustom ? DEFAULT_BUNDLER_URL : rawBundler;
  return {
    autoLockMinutes: (AUTO_LOCK_OPTIONS as readonly unknown[]).includes(saved.autoLockMinutes) ? saved.autoLockMinutes! : DEFAULT_SETTINGS.autoLockMinutes,
    rpcUrl: one(saved.rpcUrl, DEFAULT_RPC_URL), bundlerUrl,
    watchAfterRestart: typeof saved.watchAfterRestart === "boolean" ? saved.watchAfterRestart : true,
    rpcFallbackUrls: list(saved.rpcFallbackUrls), bundlerUrls: list(saved.bundlerUrls),
  };
}

const ready = (async () => {
  const saved = await ext.get<StoredSettings>("settings");
  if (saved) settings = sanitizeSettings(saved);
})();

// Serialises every state-changing core call (the core also locks per account and per key).
// Waiting and running are both bounded: a stalled send, watch, lock or RPC cannot pin restore forever.
let queue: Promise<unknown> = Promise.resolve();
let busyLabel: string | null = null;
let unlockQueue: Promise<unknown> = Promise.resolve();
function withUnlock<T>(fn: () => Promise<T>): Promise<T> {
  const run = unlockQueue.then(fn, fn);
  unlockQueue = run.catch(() => undefined);
  return run;
}

function busyMessage(): string {
  return "The wallet is busy with " + (busyLabel ?? "another wallet operation") + ". Nothing was changed. Try again when that finishes.";
}

function exclusive<T>(fn: () => Promise<T>, label = "another wallet operation", opts: { waitMs?: number; runMs?: number } = {}): Promise<T> {
  const runMs = opts.runMs ?? deadlines.exclusiveOpMs;
  let started = false;
  let cancelled = false;
  let releaseHold: () => void = () => undefined;
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });

  const mine = queue.then(async () => {
    if (cancelled) {
      releaseHold();
      throw new UserError("BUSY", busyMessage());
    }
    started = true;
    busyLabel = label;
    const tracker = core.beginSubmissionTracking();
    const work = Promise.resolve().then(() => fn());
    try {
      return await withDeadline(work, runMs, label);
    } catch (e) {
      if (e instanceof DeadlineError) throw timeoutError(label, work, tracker);
      throw e;
    } finally {
      void work.then(() => { if (busyLabel === label) busyLabel = null; releaseHold(); }, () => { if (busyLabel === label) busyLabel = null; releaseHold(); });
    }
  }, async () => {
    if (cancelled) {
      releaseHold();
      throw new UserError("BUSY", busyMessage());
    }
    started = true;
    busyLabel = label;
    const tracker = core.beginSubmissionTracking();
    const work = Promise.resolve().then(() => fn());
    try {
      return await withDeadline(work, runMs, label);
    } catch (e) {
      if (e instanceof DeadlineError) throw timeoutError(label, work, tracker);
      throw e;
    } finally {
      void work.then(() => { if (busyLabel === label) busyLabel = null; releaseHold(); }, () => { if (busyLabel === label) busyLabel = null; releaseHold(); });
    }
  });

  // Next waiter starts only after this op's work settles, even if the caller already got a timeout.
  queue = mine.then(() => hold, () => hold);

  if (opts.waitMs == null) return mine;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!started && !settled) {
        cancelled = true;
        settled = true;
        reject(new UserError("BUSY", busyMessage()));
      }
    }, opts.waitMs);
    mine.then(
      (v) => { clearTimeout(timer); if (!settled) { settled = true; resolve(v); } },
      (e) => { clearTimeout(timer); if (!settled) { settled = true; reject(e); } },
    );
  });
}

// ---- auto-lock ---------------------------------------------------------------
// Starts "now": a worker that restarted with the vault locked must not treat the first unlock as idle since epoch.
let lastActivity = Date.now();
let lockTimer: ReturnType<typeof setTimeout> | undefined;
const idleLimitMs = () => settings.autoLockMinutes * 60_000;

function touch() {
  lastActivity = Date.now();
  scheduleLock();
}
function scheduleLock() {
  clearTimeout(lockTimer);
  if (core.isLocked()) return;
  const wait = Math.max(500, idleLimitMs() - (Date.now() - lastActivity));
  lockTimer = setTimeout(() => void enforceIdle(), wait);
}
async function lockNow() {
  clearTimeout(lockTimer);
  reviews.clear();
  core.lock();
  balanceCache.clear();
  dapp.onLock();
}
async function enforceIdle() {
  if (core.isLocked()) return;
  if (Date.now() - lastActivity >= idleLimitMs()) await lockNow();
  else scheduleLock();
}

// ---- helpers -----------------------------------------------------------------
const getMeta = async (): Promise<Meta> => ({ ...EMPTY_META, ...(await ext.get<Partial<Meta>>("meta")) });
const putMeta = (m: Meta) => ext.set("meta", m);
const patchMeta = async (p: Partial<Meta>) => putMeta({ ...(await getMeta()), ...p });
const randomHex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

function requireUnlocked() {
  if (core.isLocked()) throw new UserError("LOCKED", "Your wallet is locked");
}

async function recoveryView(): Promise<RecoveryView | null> {
  const r = await ext.get<RecoveryView>("recovery");
  if (!r || typeof r !== "object" || !Number.isInteger(r.skippedLeaves)) return null;
  const list = (x: unknown) => (Array.isArray(x) ? x.filter((q) => Number.isInteger(q)) : []);
  const v = { skippedLeaves: r.skippedLeaves, blockedProposeLeaves: list(r.blockedProposeLeaves), blockedCancelLeaves: list(r.blockedCancelLeaves) };
  return v.skippedLeaves || v.blockedProposeLeaves.length || v.blockedCancelLeaves.length ? v : null;
}

async function stateView(): Promise<StateView> {
  const [meta, guard, hasVault] = await Promise.all([getMeta(), ext.get<Guard>("unlockGuard"), core.hasVault()]);
  const locked = core.isLocked();
  const stale = !locked && core.listAccounts().some((a) => a.backupStale);
  return {
    hasVault, locked,
    backupDone: meta.backupDone,
    backupStale: meta.backupDone && stale,
    backupAt: meta.backupAt,
    activeAccountId: locked ? null : meta.activeAccountId,
    autoLockMinutes: settings.autoLockMinutes,
    unlockRetryAt: guard?.retryAt ?? 0,
    kdfProgress: kdfProgress(),
    hasRecoveryPhrase: !locked && (await core.hasRecoveryPhrase().catch(() => false)),
    restoredDevice: hasVault && meta.restoredAt !== null,
    recovery: hasVault ? await recoveryView() : null,
  };
}

async function activeAccountId(): Promise<string> {
  requireUnlocked();
  const meta = await getMeta();
  const accounts = core.listAccounts();
  const found = accounts.find((a) => a.id === meta.activeAccountId) ?? accounts[0];
  if (!found) throw new UserError("NO_ACCOUNT", "No account found");
  if (found.id !== meta.activeAccountId) await putMeta({ ...meta, activeAccountId: found.id });
  return found.id;
}

const labelOf = (id: string) => core.listAccounts().find((a) => a.id === id)?.label ?? "Account";

async function readSealed<T>(name: string, fallback: T): Promise<T> {
  const raw = await core.getAppData(name);
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}
const activityKey = (accountId: string) => `activity:${accountId}`;
const knownRecipients = () => readSealed<string[]>("recipients", []);

const incomingKey = (accountId: string) => "incoming:" + accountId;
/** How long one background incoming scan may run; the next Activity open continues from the saved checkpoint. */
const INCOMING_SCAN_MS = 25_000;
const incomingRuns = new Map<string, Promise<void>>();

function normalizeToken(t: TokenInfo): TokenInfo {
  const check = validateTokenAddress(t.address);
  return check.ok ? { ...t, address: check.address } : t;
}

/** Normalize token-limit requests for tokens already in the wallet; newly typed addresses keep strict validation. */
async function policyToken(token: string): Promise<string> {
  const strict = validateAddress(token);
  if (strict.ok) return strict.address;
  const check = validateTokenAddress(token);
  if (!check.ok) return token;
  const known = (await walletTokens(await activeAccountId())).some((t) => t.address.toLowerCase() === check.address.toLowerCase());
  return known ? check.address : token;
}

async function tokenList(): Promise<TokenInfo[]> {
  const seen = new Set(DEFAULT_TOKENS.map((t) => t.address.toLowerCase()));
  const custom = (await readSealed<TokenInfo[]>("tokens", [])).filter((t) => !seen.has(t.address.toLowerCase()));
  return [...DEFAULT_TOKENS, ...custom].map(normalizeToken);
}

const detectedMeta = new Map<string, TokenInfo>();

const explorerTokens = new Map<string, { at: number; addresses: string[] }>();

/** The explorer only suggests token contracts; metadata and balances are read from chain. */
async function fetchExplorerTokens(account: string): Promise<string[]> {
  const key = account.toLowerCase();
  const prev = explorerTokens.get(key);
  if (prev && Date.now() - prev.at < 30_000) return prev.addresses;
  try {
    const r = await fetch(EXPLORER_URL + "/api/v2/addresses/" + account + "/token-balances", {
      credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(5_000),
    });
    if (!r.ok) throw new Error("explorer HTTP " + r.status);
    const body: unknown = await r.json();
    if (!Array.isArray(body)) throw new Error("unexpected explorer response");
    const addresses: string[] = [];
    for (const row of body as { token?: { address_hash?: unknown; address?: unknown; type?: unknown }; value?: unknown }[]) {
      const t = row?.token;
      if (!t || t.type !== "ERC-20" || typeof row.value !== "string" || !/^[0-9]+$/.test(row.value) || BigInt(row.value) === 0n) continue;
      const a = typeof t.address_hash === "string" ? t.address_hash : t.address;
      if (typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a)) addresses.push(a.toLowerCase());
    }
    explorerTokens.set(key, { at: Date.now(), addresses });
    return addresses;
  } catch {
    const addresses = prev?.addresses ?? [];
    explorerTokens.set(key, { at: Date.now(), addresses });
    return addresses;
  }
}

/** ERC-20s found from the explorer's token balances and from incoming transfers recorded by the wallet. */
async function detectedTokens(accountId: string, listed: readonly TokenInfo[]): Promise<TokenInfo[]> {
  const [incoming, indexed] = await Promise.all([
    readSealed<IncomingState>(incomingKey(accountId), emptyIncoming()),
    fetchExplorerTokens(core.getAddress(accountId)),
  ]);
  const seen = new Set(listed.map((t) => t.address.toLowerCase()));
  const candidates: string[] = [];
  for (const token of [...indexed, ...(incoming.items ?? []).map((it) => it.token)]) {
    if (!token) continue;
    const low = token.toLowerCase();
    if (seen.has(low) || !/^0x[0-9a-f]{40}$/.test(low)) continue;
    seen.add(low);
    candidates.push(low);
    if (candidates.length >= 50) break;
  }
  const result = await Promise.all(candidates.map(async (low): Promise<TokenInfo | null> => {
    const cached = detectedMeta.get(low);
    if (cached) return cached;
    try {
      const meta = normalizeToken({ address: low, ...(await fetchTokenMeta(settings.rpcUrl, low)) });
      detectedMeta.set(low, meta);
      return meta;
    } catch { return null; }
  }));
  return result.filter((t): t is TokenInfo => t !== null);
}

/** Every token the wallet can show or send: built-in, custom-added and detected. */
async function walletTokens(accountId: string): Promise<(TokenInfo & { custom?: boolean; detected?: boolean })[]> {
  const custom = new Set((await readSealed<TokenInfo[]>("tokens", [])).map((t) => t.address.toLowerCase()));
  const listed = await tokenList();
  const detected = await detectedTokens(accountId, listed);
  return [
    ...listed.map((t) => (custom.has(t.address.toLowerCase()) ? { ...t, custom: true } : t)),
    ...detected.map((t) => ({ ...t, detected: true })),
  ].map((t) => ({ ...t, symbol: cleanTokenText(t.symbol) || "Token", name: cleanTokenText(t.name) || cleanTokenText(t.symbol) || "Token" }));
}

async function listTokensWithBalances(accountId: string): Promise<TokenBalanceView[]> {
  const all = await walletTokens(accountId);
  const addr = core.getAddress(accountId);
  const addrs = all.map((t) => t.address);
  const snap = await balanceCache.refresh(accountId, () => fetchAccountBalances(settings.rpcUrl, addr, addrs, settings.rpcFallbackUrls));
  const bals = snap.tokens;
  return all
    .map((t) => ({ ...t, accountId, balanceRaw: bals[t.address.toLowerCase()] ?? null }))
    .filter((t) => !t.detected || t.balanceRaw === null || BigInt(t.balanceRaw) > 0n);
}

/**
 * PQAccountV2.4 charges ERC-20 transfers against a per-token daily cap (default 0). Older accounts (V2.2) have no
 * such cap. Returns a user-facing reason when the cap would refuse this transfer, else null.
 */
async function tokenCapProblem(account: string, token: string, recipient: string, amount: bigint, symbol: string, decimals: number, onWarning: (warning: string) => void): Promise<string | null> {
  let limitReverted = false;
  const [versionHex, limitHex, remainingHex, allowHex] = await Promise.all([
    policyCall(account, POLICY_SELECTORS.version),
    policyCall(account, policyAddressArg(POLICY_SELECTORS.tokenDailyLimit, token), () => { limitReverted = true; }),
    policyCall(account, policyAddressArg(POLICY_SELECTORS.tokenRemainingToday, token)),
    policyCall(account, policyAddressArg(POLICY_SELECTORS.allowlistStatus, recipient)),
  ]);
  const version = decodeVersionString(versionHex);
  const warn = () => onWarning("Couldn't read this account's daily limit for " + symbol + ". If the transfer exceeds that limit, the account contract will reject it and you will still pay the network fee.");
  if (version !== null && Number.parseFloat(version) < 2.4) return null;
  const capped = version !== null && Number.parseFloat(version) >= 2.4;
  if (limitHex === "0x" && !capped) return null; // undeployed account
  if (limitHex === null && !capped && limitReverted) return null; // V2.2 has no tokenDailyLimit()
  if (allowHex && policyWord(allowHex, 0) === 1n) return null;
  const limit = limitHex ? policyWord(limitHex, 0) : null;
  const remaining = remainingHex ? policyWord(remainingHex, 0) : null;
  if (limit === null || remaining === null) {
    if (limit === 0n) return "This account's daily limit for " + symbol + " is 0, so token sends are blocked. Set a token limit in Settings, under Token limits & allowlist.";
    warn();
    return null;
  }
  if (amount <= remaining) return null;
  if (limit === 0n) return "This account's daily limit for " + symbol + " is 0, so token sends are blocked. Set a token limit in Settings, under Token limits & allowlist.";
  return "This send is over the account's daily limit for " + symbol + " (" + formatUnits(remaining, Math.min(6, decimals), decimals) + " " + symbol + " left today).";
}


function refreshIncoming(id: string, address: string): Promise<void> {
  const running = incomingRuns.get(id);
  if (running) return running;
  const run = (async () => {
    const prev = await readSealed<IncomingState>(incomingKey(id), emptyIncoming());
    const knownTokens = new Set((await tokenList()).map((t) => t.address.toLowerCase()));
    const wqms = DEFAULT_TOKENS.find((t) => t.symbol === "WQMS")!.address;
    await scanIncoming(new ScanRpc(settings.rpcUrl), { entryPoint: ENTRYPOINT_V07, wqms, knownTokens }, address, prev, Date.now() + INCOMING_SCAN_MS, async (st) => {
      if (!core.isLocked()) await core.putAppData(incomingKey(id), JSON.stringify(st));
    });
  })().catch(() => undefined).finally(() => { incomingRuns.delete(id); });
  incomingRuns.set(id, run);
  return run;
}

/** The wallet's own activity plus incoming transfers, newest first. */
function mergeActivity(own: ActivityItem[], incoming: IncomingItem[], tokens: TokenInfo[]): ActivityItem[] {
  const byAddr = new Map(tokens.map((t) => [t.address.toLowerCase(), t]));
  const received: ActivityItem[] = incoming.filter((i) => i && i.kind === "receive" && typeof i.valueWei === "string" && /^\d+$/.test(i.valueWei)).map((i) => {
    const t = i.token ? byAddr.get(i.token.toLowerCase()) : undefined;
    return {
      kind: "receive", txHash: i.txHash, userOpHash: null, to: null, from: i.from, valueWei: i.valueWei, leaf: null, at: i.at, status: "included",
      token: i.token, logIndex: i.logIndex, ...(i.via ? { via: i.via } : {}),
      symbol: i.token ? (t?.symbol ?? "tokens") : "QMS",
      decimals: i.token ? (t ? t.decimals : null) : 18,
    };
  });
  return [...own, ...received].sort((a, b) => b.at - a.at).slice(0, ACTIVITY_LIMIT);
}

// Serializes every read-modify-write of an account's activity list, so enrichment cannot overwrite a newly recorded item.
let activityWrites: Promise<unknown> = Promise.resolve();
function withActivityWrites<T>(fn: () => Promise<T>): Promise<T> {
  const run = activityWrites.then(fn, fn);
  activityWrites = run.catch(() => undefined);
  return run;
}

// Activity of sends that finished while the wallet was locked. Encrypted to a vault-held key and flushed on unlock.
interface DeferredActivity { id: string; recipient: string | null; item: ActivityItem }
const DEFERRED_STORAGE = "deferredActivity";
const DEFERRED_KEY = "deferred-activity-key";
let deferredQueue: Promise<unknown> = Promise.resolve();
function withDeferred<T>(fn: () => Promise<T>): Promise<T> {
  const run = deferredQueue.then(fn, fn);
  deferredQueue = run.catch(() => undefined);
  return run;
}

async function deferredPublicKey(): Promise<JsonWebKey> {
  let keys: DeferredKeys | null = await readSealed<DeferredKeys | null>(DEFERRED_KEY, null);
  if (!keys) {
    keys = await createDeferredKeys();
    await core.putAppData(DEFERRED_KEY, JSON.stringify(keys));
  }
  return keys.publicKey;
}

async function flushDeferredActivity(): Promise<void> {
  await withDeferred(async () => {
    if (core.isLocked()) return;
    const pending = (await ext.get<SealedDeferred[]>(DEFERRED_STORAGE)) ?? [];
    if (pending.length === 0) return;
    const keys = await readSealed<DeferredKeys | null>(DEFERRED_KEY, null);
    if (!keys) return;
    const remaining: SealedDeferred[] = [];
    for (const sealed of pending) {
      if (core.isLocked()) { remaining.push(sealed); continue; }
      try {
        const d = await openDeferred<DeferredActivity>(keys.privateKey, sealed);
        await recordActivity(d.id, d.item);
        if (d.recipient) {
          const known = await knownRecipients();
          if (!known.includes(d.recipient)) await core.putAppData("recipients", JSON.stringify([...known, d.recipient].slice(-500)));
        }
      } catch {
        remaining.push(sealed);
      }
    }
    if (remaining.length) await ext.set(DEFERRED_STORAGE, remaining);
    else await ext.remove(DEFERRED_STORAGE);
  });
}

async function deferActivity(publicKey: JsonWebKey, d: DeferredActivity): Promise<void> {
  const sealed = await sealDeferred(publicKey, d);
  await withDeferred(async () => {
    const pending = (await ext.get<SealedDeferred[]>(DEFERRED_STORAGE)) ?? [];
    await ext.set(DEFERRED_STORAGE, [...pending, sealed]);
  });
  // The user may have unlocked between the lock check and this write.
  if (!core.isLocked()) await flushDeferredActivity().catch(() => undefined);
}

function hashEq(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!(a && b && a.toLowerCase() === b.toLowerCase());
}

function statusRank(status: ActivityItem["status"] | undefined): number {
  if (status === "included") return 3;
  if (status === "reverted") return 2;
  return 1;
}

function mergeWrittenActivity(list: ActivityItem[], item: ActivityItem): ActivityItem[] | null {
  const sameHash = (a: ActivityItem) => hashEq(item.userOpHash, a.userOpHash);
  const matches = (a: ActivityItem) => sameHash(a) || !!(item.lateId && a.lateId === item.lateId);
  const idx = list.findIndex(matches);
  if (idx < 0) return [item, ...list].slice(0, ACTIVITY_LIMIT);
  const existing = list.find((a) => sameHash(a) && statusRank(a.status) >= 2) ?? list.find(sameHash) ?? list[idx]!;
  let merged = { ...existing };
  if (!existing.userOpHash && item.userOpHash) {
    merged = { ...existing, ...item, at: existing.at };
  } else if (statusRank(item.status) > statusRank(existing.status)) {
    merged = { ...existing, status: item.status, txHash: item.txHash ?? existing.txHash, reason: item.reason ?? existing.reason, leaf: item.leaf ?? existing.leaf, userOpHash: item.userOpHash ?? existing.userOpHash };
  } else if (item.reason && !existing.reason) {
    merged = { ...existing, reason: item.reason };
  }
  if (!merged.lateId && item.lateId) merged.lateId = item.lateId;
  const next = list.flatMap((a, i) => i === idx ? [merged] : matches(a) ? [] : [a]);
  return JSON.stringify(next) === JSON.stringify(list) ? null : next;
}

async function recordActivity(accountId: string, item: ActivityItem) {
  await withActivityWrites(async () => {
    const list = await readSealed<ActivityItem[]>(activityKey(accountId), []);
    const next = mergeWrittenActivity(list, item);
    if (next) await core.putAppData(activityKey(accountId), JSON.stringify(next));
  });
}

/** Timed-out ops: encrypted pending Activity that survives a service-worker restart. Same scheme as deferred Activity. */
const LATE_STORAGE = "lateActivity";
interface LateActivity { id: string; recipient: string | null; item: ActivityItem; linkOnly?: boolean; receiptBy?: number }
const LATE_RECONCILE_MS = 2_000;
const NOT_SENT_REASON = "This operation was not sent.";
const RECEIPT_TIMEOUT_REASON = "No receipt arrived before the timeout.";
const REJECTED_REASON = "The bundler rejected this operation.";
const FAILED_REASON = "This operation failed.";

function receiptWaitMs(): number {
  try { return core.receiptWaitMs; } catch { return 180_000; }
}

function failureReason(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (/refus|reject/i.test(msg)) return REJECTED_REASON + (msg ? " " + msg : "");
  return msg ? FAILED_REASON + " " + msg : FAILED_REASON;
}

function pendingLooksRejected(warning: string | undefined): boolean {
  return !!warning && /refus|reject/i.test(warning);
}

async function persistLateActivity(publicKey: JsonWebKey, d: LateActivity): Promise<void> {
  const sealed = await sealDeferred(publicKey, d);
  await withDeferred(async () => {
    const pending = (await ext.get<SealedDeferred[]>(LATE_STORAGE)) ?? [];
    await ext.set(LATE_STORAGE, [...pending, sealed]);
  });
}

async function dropLateActivity(accountId: string, userOpHash: string | null, lateId?: string): Promise<void> {
  if (core.isLocked()) return;
  await withDeferred(async () => {
    if (core.isLocked()) return;
    const pending = (await ext.get<SealedDeferred[]>(LATE_STORAGE)) ?? [];
    if (pending.length === 0) return;
    const keys = await readSealed<DeferredKeys | null>(DEFERRED_KEY, null);
    if (!keys) return;
    const remaining: SealedDeferred[] = [];
    for (const sealed of pending) {
      try {
        const d = await openDeferred<LateActivity>(keys.privateKey, sealed);
        const sameAccount = d.id === accountId;
        const sameHash = sameAccount && hashEq(userOpHash, d.item.userOpHash);
        const sameId = sameAccount && !!(lateId && d.item.lateId === lateId);
        if (sameHash || sameId) continue;
        remaining.push(sealed);
      } catch {
        remaining.push(sealed);
      }
    }
    if (remaining.length) await ext.set(LATE_STORAGE, remaining);
    else await ext.remove(LATE_STORAGE);
  });
}

/** Copy sealed timeout stubs into Activity without chain reads or the account lock. */
async function publishLateStubs(): Promise<void> {
  if (core.isLocked()) return;
  const pending = (await ext.get<SealedDeferred[]>(LATE_STORAGE)) ?? [];
  if (pending.length === 0) return;
  const keys = await readSealed<DeferredKeys | null>(DEFERRED_KEY, null);
  if (!keys) return;
  for (const sealed of pending) {
    if (core.isLocked()) return;
    try {
      const d = await openDeferred<LateActivity>(keys.privateKey, sealed);
      if (d.linkOnly) {
        await recordActivity(d.id, { ...d.item, status: d.item.status ?? "pending" });
        continue;
      }
      await recordActivity(d.id, { ...d.item, status: d.item.status ?? "pending" });
    } catch { /* skip a record this vault cannot open */ }
  }
}

function scheduleLateReconcile(): void {
  void withDeadline(reconcileLateActivity(), LATE_RECONCILE_MS, "reconciling activity").catch(() => undefined);
}

/** Match persisted late entries to the stored pending ledger and chain logs. Never takes the account lock. */
async function reconcileLateActivity(): Promise<void> {
  if (core.isLocked()) return;
  const snapshot = await withDeferred(async () => {
    if (core.isLocked()) return null;
    const pending = (await ext.get<SealedDeferred[]>(LATE_STORAGE)) ?? [];
    if (pending.length === 0) return null;
    const keys = await readSealed<DeferredKeys | null>(DEFERRED_KEY, null);
    if (!keys) return null;
    const entries: { sealed: SealedDeferred; d?: LateActivity }[] = [];
    for (const sealed of pending) {
      try { entries.push({ sealed, d: await openDeferred<LateActivity>(keys.privateKey, sealed) }); }
      catch { entries.push({ sealed }); }
    }
    return { keys, entries };
  });
  if (!snapshot || core.isLocked()) return;
  const { keys, entries } = snapshot;
  const links = entries.flatMap((e) => e.d?.linkOnly ? [e.d] : []);
  const remaining: SealedDeferred[] = [];
  const owners = new Map<SealedDeferred, (typeof entries)[number]>();
  const completed = new Set<(typeof entries)[number]>();
  for (const entry of entries) {
    const keep = (sealed: SealedDeferred) => { keep(sealed); owners.set(sealed, entry); };
    const d = entry.d;
    if (!d) { keep(entry.sealed); continue; }
    if (d.linkOnly) continue;
    const link = links.filter((l) => l.id === d.id && l.item.lateId && l.item.lateId === d.item.lateId).at(-1);
    const current: LateActivity = link ? { ...d, item: { ...d.item, userOpHash: link.item.userOpHash, leaf: link.item.leaf } } : d;
    if (core.isLocked()) {
      keep(link ? await sealDeferred(keys.publicKey, current) : entry.sealed);
      continue;
    }
    try {
      const resolved = await resolveLateActivity(current);
      if (!resolved) {
        keep(link ? await sealDeferred(keys.publicKey, current) : entry.sealed);
        continue;
      }
      await recordActivity(d.id, resolved.item);
      if (resolved.item.status === "included") {
        if (d.recipient) {
          const known = await knownRecipients();
          if (!known.includes(d.recipient)) await core.putAppData("recipients", JSON.stringify([...known, d.recipient].slice(-500)));
        }
        completed.add(entry);
        continue;
      }
      keep(await sealDeferred(keys.publicKey, { ...current, item: resolved.item }));
    } catch {
      keep(link ? await sealDeferred(keys.publicKey, current) : entry.sealed);
    }
  }
  if (entries.some((e) => !e.d)) {
    for (const e of entries) if (e.d?.linkOnly) { remaining.push(e.sealed); owners.set(e.sealed, e); }
  }
  await withDeferred(async () => {
    // Reconciliation awaits chain reads. Keep writes made meanwhile, and do not restore entries removed meanwhile.
    const id = (sealed: SealedDeferred) => JSON.stringify(sealed.iv) + ":" + JSON.stringify(sealed.data);
    const latest = (await ext.get<SealedDeferred[]>(LATE_STORAGE)) ?? [];
    const original = new Set(entries.map((e) => id(e.sealed)));
    const present = new Set(latest.map(id));
    const next = remaining.filter((sealed) => {
      const owner = owners.get(sealed);
      return !owner || present.has(id(owner.sealed));
    });
    for (const sealed of latest) {
      if (original.has(id(sealed))) continue;
      if (completed.size) {
        try {
          const added = await openDeferred<LateActivity>(keys.privateKey, sealed);
          const done = [...completed].some((e) => e.d && added.linkOnly && added.id === e.d.id && !!added.item.lateId && added.item.lateId === e.d.item.lateId);
          if (done) continue;
        } catch { /* keep a record this vault cannot open */ }
      }
      next.push(sealed);
    }
    if (next.length) await ext.set(LATE_STORAGE, next);
    else await ext.remove(LATE_STORAGE);
  });
}

async function resolveLateActivity(d: LateActivity): Promise<{ item: ActivityItem } | null> {
  if (core.isLocked()) return null;
  const item = { ...d.item };
  if (!item.userOpHash) {
    if (item.lateId && runningLate.has(item.lateId)) return { item: { ...item, status: "pending" } };
    return { item: { ...item, status: "reverted", reason: NOT_SENT_REASON } };
  }
  const address = core.getAddress(d.id);
  let sendsFailed = false;
  const sends = await core.storedPendingSends(d.id).catch(() => { sendsFailed = true; return []; });
  let landedFailed = false;
  const landed = await watchChain.readLandedUserOps(address).catch(() => { landedFailed = true; return [] as LandedUserOp[]; });
  const list = await readSealed<ActivityItem[]>(activityKey(d.id), []);
  const hash = item.userOpHash.toLowerCase();
  const hit = landed.find((l) => l.userOpHash.toLowerCase() === hash);
  if (hit) return { item: { ...item, userOpHash: hit.userOpHash, leaf: item.leaf ?? Number((hit.nonce >> 64n) & 0xffffffffn), status: hit.success ? "included" : "reverted", reason: hit.success ? undefined : "The transaction failed on chain." } };
  const still = sends.find((p) => p.userOpHash.toLowerCase() === hash);
  const receiptBy = d.receiptBy ?? (item.at + receiptWaitMs());
  if (still) {
    if (Date.now() >= receiptBy) return { item: { ...item, userOpHash: still.userOpHash, leaf: still.leaf, status: "reverted", reason: RECEIPT_TIMEOUT_REASON } };
    return { item: { ...item, userOpHash: still.userOpHash, leaf: still.leaf, status: "pending" } };
  }
  const existing = list.find((a) => hashEq(a.userOpHash, hash));
  if (existing?.status && existing.status !== "pending") return { item: { ...item, ...existing } };
  if (sendsFailed || landedFailed) return { item: { ...item, status: "pending" } };
  if (item.lateId && runningLate.has(item.lateId) && Date.now() < receiptBy) return { item: { ...item, status: "pending" } };
  return { item: { ...item, status: "reverted", reason: Date.now() >= receiptBy ? RECEIPT_TIMEOUT_REASON : FAILED_REASON } };
}

/** Write Activity now, or seal it for the next unlock if the wallet is locked. Never store transaction details in plaintext. */
async function writeActivityOrDefer(accountId: string, item: ActivityItem, deferredKey: JsonWebKey | null, recipient: string | null = null): Promise<void> {
  const ctx = timeoutContext;
  if (ctx && !item.lateId) item = { ...item, lateId: ctx.id };
  if (ctx && item.status === "pending") item = { ...item, status: "reverted", reason: item.reason ?? ctx.lastReason ?? RECEIPT_TIMEOUT_REASON };
  if (ctx && item.status === "reverted" && !item.reason) item = { ...item, reason: ctx.lastReason ?? FAILED_REASON };
  if (!core.isLocked()) {
    try {
      await recordActivity(accountId, item);
      if (item.status === "included") await dropLateActivity(accountId, item.userOpHash, item.lateId).catch(() => undefined);
      return;
    } catch { /* vault may have locked during the write */ }
  }
  let key = deferredKey;
  if (!key && !core.isLocked()) key = await deferredPublicKey().catch(() => null);
  if (!key) return;
  await deferActivity(key, { id: accountId, recipient, item }).catch(() => undefined);
}

async function persistTimeoutActivity(accountId: string, item: ActivityItem, deferredKey: JsonWebKey | null, recipient: string | null = null): Promise<void> {
  const ctx = timeoutContext;
  let key = deferredKey;
  if (!key && !core.isLocked()) key = await deferredPublicKey().catch(() => null);
  if (!key) return;
  const address = core.activityAddress(accountId);
  const sent = ctx?.tracker?.items.filter((s) => s.address === address).at(-1);
  const pendingItem: ActivityItem = {
    ...item, status: "pending", userOpHash: item.userOpHash ?? sent?.userOpHash ?? null,
    txHash: item.txHash ?? null, leaf: item.leaf ?? sent?.leaf ?? null,
    ...(ctx ? { lateId: ctx.id } : {})
  };
  const receiptBy = Date.now() + receiptWaitMs();
  if (ctx) {
    ctx.accountId = accountId;
    ctx.address = address;
    ctx.deferredKey = key;
    ctx.recipient = recipient;
    ctx.item = pendingItem;
    ctx.receiptBy = receiptBy;
  }
  await persistLateActivity(key, { id: accountId, recipient, item: pendingItem, receiptBy });
  if (!core.isLocked()) await recordActivity(accountId, pendingItem).catch(() => undefined);
  if (ctx?.tracker && address) {
    const publicKey = key;
    const saveLink = async (s: { address: string; userOpHash: string; leaf: number }) => {
      if (s.address !== address) return;
      const linked = { ...pendingItem, userOpHash: s.userOpHash as Hex, leaf: s.leaf };
      if (ctx) ctx.item = linked;
      await persistLateActivity(publicKey, { id: accountId, recipient, item: linked, linkOnly: true, receiptBy });
      if (!core.isLocked()) await recordActivity(accountId, linked).catch(() => undefined);
    };
    ctx.tracker.listeners.push(saveLink);
    const latest = ctx.tracker.items.filter((s) => s.address === address).at(-1);
    if (latest && latest.userOpHash !== pendingItem.userOpHash) await saveLink(latest);
  }
}

function settleLateSend(send: any, warning?: string): any {
  if (!send || typeof send !== "object") return send;
  if (send.status === "included") return send;
  if (send.status === "reverted") return { ...send, reason: send.reason ?? "The transaction failed on chain." };
  if (send.status === "pending" || send.userOpHash) {
    if (pendingLooksRejected(warning) || pendingLooksRejected(send.warning)) return { ...send, status: "reverted", reason: REJECTED_REASON };
    return { ...send, status: "reverted", reason: RECEIPT_TIMEOUT_REASON };
  }
  return send;
}

function settleLateRes(lateRes: any): any {
  if (!lateRes || typeof lateRes !== "object") return lateRes;
  if (lateRes.lastSend) {
    const lastSend = settleLateSend(lateRes.lastSend, lateRes.warning ?? lateRes.lastSend.warning);
    return { ...lateRes, lastSend, status: lastSend.status, userOpHash: lateRes.userOpHash ?? lastSend.userOpHash, reason: lastSend.reason };
  }
  if (lateRes.send) {
    const send = settleLateSend(lateRes.send, lateRes.warning ?? lateRes.send.warning);
    return { ...lateRes, send, reason: send.reason };
  }
  return settleLateSend(lateRes, lateRes.warning);
}

async function writeLateFailure(ctx: TimeoutContext | undefined, err: unknown): Promise<void> {
  if (!ctx?.accountId || !ctx.item) return;
  const address = ctx.address ?? core.activityAddress(ctx.accountId);
  const sent = ctx.tracker?.items.filter((s) => !address || s.address === address).at(-1);
  const hash = (ctx.item.userOpHash ?? sent?.userOpHash ?? null) as ActivityItem["userOpHash"];
  const reason = hash ? failureReason(err) : NOT_SENT_REASON;
  ctx.lastReason = reason;
  const item: ActivityItem = {
    ...ctx.item,
    userOpHash: hash,
    leaf: ctx.item.leaf ?? sent?.leaf ?? null,
    status: "reverted",
    reason,
    lateId: ctx.id,
  };
  await writeActivityOrDefer(ctx.accountId, item, ctx.deferredKey ?? null, ctx.recipient ?? null);
}

function watchLateResult(e: unknown, write: (lateRes: any) => Promise<void>): void {
  const late = lateWork(e);
  if (!late) return;
  const ctx = timeoutContexts.get(late);
  void late.then(
    (lateRes) => {
      const settled = settleLateRes(lateRes);
      if (ctx && settled?.reason) ctx.lastReason = settled.reason;
      return write(settled);
    },
    (err) => {
      const lastSend = err !== null && typeof err === "object" ? (err as { lastSend?: unknown }).lastSend : undefined;
      if (lastSend) {
        const settled = settleLateRes({ lastSend, warning: err instanceof Error ? err.message : undefined });
        if (ctx && settled?.reason) ctx.lastReason = settled.reason;
        return write(settled);
      }
      return writeLateFailure(ctx, err);
    },
  ).catch(() => undefined);
}

async function watchTimedOut(e: unknown, persist: () => Promise<void>, write: (lateRes: any) => Promise<void>): Promise<void> {
  const late = lateWork(e);
  const ctx = late ? timeoutContexts.get(late) : undefined;
  if (e instanceof UserError && e.code === "TIMEOUT") await inTimeoutContext(ctx, persist).catch(() => undefined);
  watchLateResult(e, (lateRes) => inTimeoutContext(ctx, () => write(lateRes)));
}

function rotationActivityItem(r: { phase: string; txHash?: string | null; userOpHash?: string | null; send?: { status: ActivityItem["status"]; txHash?: string | null; userOpHash: string; leaf: number } }): ActivityItem | null {
  if (!r.send) return null;
  const status = r.phase === "finalize-failed" ? "reverted" : r.phase === "finalize-pending" ? "pending" : r.send.status;
  return { kind: r.phase === "proposed" || r.phase === "propose-pending" || r.phase === "half-pending" ? "rotation-proposed" : "rotation", status, txHash: r.txHash ?? null, userOpHash: r.userOpHash ?? null, to: null, valueWei: "0", leaf: r.send.leaf, at: Date.now() };
}

const USEROP_EVENT_TOPIC = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
/** Logs emitted while this UserOp executed: after the previous UserOperationEvent, up to its own. Null if not found. */
function ownUserOpLogs(logs: ReceiptLogLike[], userOpHash: string | null): { logs: ReceiptLogLike[]; success: boolean | null } | null {
  if (!userOpHash || !Array.isArray(logs)) return null;
  const isUoe = (l: ReceiptLogLike | null) => !!l && Array.isArray(l.topics) && l.topics[0]?.toLowerCase() === USEROP_EVENT_TOPIC;
  const end = logs.findIndex((l) => isUoe(l) && l.topics?.[1]?.toLowerCase() === userOpHash.toLowerCase());
  if (end < 0) return null;
  let start = 0;
  for (let i = end - 1; i >= 0; i--) if (isUoe(logs[i]!)) { start = i + 1; break; }
  const d = logs[end]!.data;
  const success = typeof d === "string" && /^0x[0-9a-fA-F]{128,}$/.test(d) ? BigInt("0x" + d.slice(66, 130)) !== 0n : null;
  return { logs: logs.slice(start, end).filter((l) => !!l), success };
}

const enrichRuns = new Map<string, Promise<void>>();
function enrichLegacyActivity(id: string, address: string): Promise<void> {
  const running = enrichRuns.get(id);
  if (running) return running;
  const run = (async () => {
    const list = await readSealed<ActivityItem[]>(activityKey(id), []);
    const candidates = list.filter((it) => it.kind === "send" && !it.classified && it.txHash).slice(0, 10);
    if (candidates.length === 0) return;
    const tokens = await tokenList();
    const rpc = new ScanRpc(settings.rpcUrl);
    let changed = false;
    const byHash = new Map<string, Partial<ActivityItem>>();
    for (const it of candidates) {
      if (core.isLocked() || !it.txHash) break;
      try {
        const receipt = await rpc.call<{ logs?: ReceiptLogLike[]; status?: string } | null>("eth_getTransactionReceipt", [it.txHash]);
        if (!receipt) continue;
        const val = /^\d+$/.test(it.valueWei) ? BigInt(it.valueWei) : 0n;
        const own = ownUserOpLogs(receipt.logs ?? [], it.userOpHash);
        const cls = classifyFromLogs(own ? own.logs : (receipt.logs ?? []), address, tokens, it.to, val);
        const status = receipt.status === "0x0" || own?.success === false ? "reverted" as const : it.status;
        byHash.set(it.txHash, { ...(cls ?? {}), status, classified: true });
        changed = true;
      } catch { /* ignore transient RPC errors */ }
    }
    if (!changed || core.isLocked()) return;
    await withActivityWrites(async () => {
      if (core.isLocked()) return;
      const latest = await readSealed<ActivityItem[]>(activityKey(id), []);
      const updated = latest.map((it) => (it.txHash && byHash.has(it.txHash) ? { ...it, ...byHash.get(it.txHash)! } : it));
      await core.putAppData(activityKey(id), JSON.stringify(updated));
    });
  })().catch(() => undefined).finally(() => { enrichRuns.delete(id); });
  enrichRuns.set(id, run);
  return run;
}

const leafView = (l: LeafStatus): LeafView => ({ used: l.used, total: l.total, warn: l.warn, urgent: l.urgent, remaining: l.remaining, mustRotate: l.mustRotate });
const statusView = (s: AccountStatus): StatusView => ({
  deployed: s.deployed, dailyLimitWei: s.dailyLimitWei.toString(), remainingTodayWei: s.remainingTodayWei.toString(), keyHeld: s.keyHeld,
  pendingDailyLimit: s.pendingDailyLimit ? { valueWei: s.pendingDailyLimit.valueWei.toString(), executeAfter: s.pendingDailyLimit.executeAfter } : null,
  rotation: { phase: s.rotation.phase, executeAfter: s.rotation.executeAfter ?? null, chainTime: s.rotation.chainTime },
});

function parseDailyLimit(raw: string | undefined): bigint | undefined {
  if (raw === undefined) return undefined;
  const wei = parseAmount(raw);
  if (wei === null || wei <= 0n || wei > MAX_DAILY_LIMIT_WEI) throw new UserError("BAD_LIMIT", "Enter a daily limit above 0 and at most 1,000,000 QMS");
  return wei;
}

/** Builds the active account's signing tree shortly after unlock, so the first Sign & Send doesn't wait for it. */
function prewarm() {
  setTimeout(() => { if (!core.isLocked()) void activeAccountId().then((id) => core.prewarmKeys(id), () => undefined); }, 1500);
}

async function afterVaultReady(patch: Partial<Meta>) {
  await putMeta({ ...EMPTY_META, ...patch, activeAccountId: core.listAccounts()[0]?.id ?? null });
  touch();
  prewarm();
}

/**
 * B-08: the core proposes on any free proposal slot (1008-1015), even below its counter, so this key can no longer
 * propose only once all 8 are used on chain. Shown as its own state instead of a generic failure.
 */
const PROPOSE_LEAVES = Array.from({ length: 8 }, (_, i) => 1008 + i);
async function proposeBlocked(id: string, status: AccountStatus): Promise<boolean | null> {
  if (!status.deployed || status.rotation.phase !== "not-proposed") return false;
  try {
    const used = await watchChain.readLeafUsage(core.getAddress(id), status.epoch, PROPOSE_LEAVES);
    return used.length === PROPOSE_LEAVES.length && used.every(Boolean);
  } catch { return null; }
}
const PROPOSE_BLOCKED_TEXT = "All 8 proposal slots of this key are used, so it can't propose a new key rotation. Nothing was signed. It can still cancel a pending key change. If you didn't use them, your key may be in use elsewhere: move your funds to a new account from a clean device.";

/** R5 gas: what the rotation screen shows about fee caps. Read-only; null when the chain can't be read. */
async function gasCapsView(id: string): Promise<GasCapsView | null> {
  try {
    const [c, price] = await Promise.all([core.getGasCaps(id), Promise.resolve().then(() => chain.getGasPrice()).catch(() => null)]);
    return {
      rotationCapWei: c.rotationCapWei.toString(), cancelMaxFeePerGasWei: c.cancelMaxFeePerGas.toString(), proposeMaxFeePerGasWei: c.proposeMaxFeePerGas.toString(),
      onChainRotationCap: c.onChainRotationCap, currentGasPriceWei: price === null ? null : price.toString(),
    };
  } catch { return null; }
}

// ---- R5-3 pending-send reconcile ------------------------------------------------
// While unlocked, the held pending-send charges are checked against the chain every few minutes (and by the core right
// after unlock); the ones that provably can no longer land are cleared. Never on age alone.
const RECONCILE_ALARM = "qms-pending-reconcile";
const RECONCILE_PERIOD_MIN = 10;
let lastReconcile: { at: number; reports: PendingReconcileReport[] } | null = null;
async function reconcilePending(): Promise<void> {
  if (core.isLocked()) return;
  try { lastReconcile = { at: Date.now(), reports: await core.reconcileAllPendingSends() }; } catch { /* locked meanwhile or chain unreachable */ }
}
function pendingCheckView(accountId: string): PendingCheckView | null {
  const src = lastReconcile ?? (core.lastPendingReconcile() ? { at: null, reports: core.lastPendingReconcile()! } : null);
  if (!src) return null;
  const r = src.reports.find((x) => x.accountId === accountId);
  const foreign = !!r?.cleared.some((c) => c.reason === "foreign");
  const unattributed = !!r?.cleared.some((c) => c.reason === "unverified");
  return { at: src.at, cleared: r?.cleared.length ?? 0, held: r?.held ?? 0, foreign, unattributed, incomplete: !!r?.warning && !foreign && !unattributed };
}
/**
 * R5: backup RPCs and extra bundlers. Each must be https (http only for this computer), allowed by the browser, and
 * on chain 19480; a bundler must also serve this wallet's EntryPoint. The main URL and duplicates are dropped.
 */
async function checkedExtraUrls(raw: string[], main: string, kind: "rpc" | "bundler"): Promise<string[]> {
  if (raw.length > MAX_EXTRA_URLS) throw new UserError("BAD_URL", `Add at most ${MAX_EXTRA_URLS}`);
  const out: string[] = [];
  for (const r of raw) {
    const check = validateServiceUrl(r);
    if (!check.ok) throw new UserError("BAD_URL", check.error);
    if (check.url === main || out.includes(check.url)) continue;
    if (!(await chrome.permissions.contains({ origins: [check.pattern] }))) throw new UserError("PERMISSION", "Allow access to that host first");
    if (kind === "rpc") {
      const id = await fetchChainId(check.url).catch(() => null);
      if (id !== CHAIN_ID) throw new UserError("WRONG_CHAIN", `${check.url} is not QMS Testnet 2 (chain ${CHAIN_ID}), or it didn't answer`);
    } else {
      const v = await checkBundler(check.url, CHAIN_ID, ENTRYPOINT_V07).catch(() => null);
      if (v !== "ok") throw new UserError("WRONG_CHAIN", v === "no-entrypoint" ? `${check.url} doesn't serve this wallet's EntryPoint` : `${check.url} is not a QMS Testnet 2 (chain ${CHAIN_ID}) bundler, or it didn't answer`);
    }
    out.push(check.url);
  }
  return out;
}

// ---- handlers ----------------------------------------------------------------
type Handlers = { [K in Request["type"]]: (req: Extract<Request, { type: K }>) => Promise<ResponseMap[K]> };

/** The review step behind the Send screen and site requests: same checks, quote and warnings. data "0x": a plain transfer. */
async function reviewCall(to: string, valueWei: bigint | null, data: Hex, recipient?: string, onBundlerEstimateError?: (e: unknown) => never): Promise<ReviewView> {
  await adoptLandedRotations();
  const id = await activeAccountId();
  if (!(await getMeta()).backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before your first send");
  const check = validateAddress(to);
  if (!check.ok) throw new UserError("BAD_ADDRESS", check.error);
  if (valueWei === null || (data === "0x" ? valueWei <= 0n : valueWei < 0n)) throw new UserError("BAD_AMOUNT", "Enter an amount greater than zero");
  const from = core.getAddress(id);
  const [leaf, status, known] = await Promise.all([core.getLeafStatus(id), core.getAccountStatus(id), knownRecipients()]);
  if (leaf.mustRotate) throw new CoreError("KEYS_EXHAUSTED", "ordinary leaves used up");
  if (status.rotation.phase === "foreign-pending" || status.rotation.phase === "foreign-half-pending") throw new CoreError("ROTATION_PENDING_FOREIGN", "foreign rotation pending");
  if (!status.keyHeld) throw new CoreError("KEY_MISMATCH", "chain key not held");
  // For a token transfer, tx.to is the token contract; the warnings are about the recipient inside the calldata.
  const party = recipient ? validateAddress(recipient) : check;
  const partyAddr = party.ok ? party.address : check.address;
  const params: SendParams = { accountId: id, to: check.address, valueWei, data };
  // A native amount above the balance makes the bundler estimate fail, which would hide the real reason.
  if (data === "0x") {
    const have = await chain.getBalance(from).catch(() => null);
    if (have !== null && valueWei > have) throw new UserError("INSUFFICIENT_FUNDS", "Not enough QMS in this account for this amount. Nothing was signed.");
  }
  const [balance, quote, contract] = await Promise.all([
    chain.getBalance(from).catch(() => null),
    exclusive(() => core.estimate(params), "estimating a send").catch((e: unknown) => {
      if (onBundlerEstimateError && e instanceof CoreError && e.code === "BUNDLER") return onBundlerEstimateError(e);
      throw e;
    }),
    chain.isContract(partyAddr).catch(() => false),
  ]);
  const lower = partyAddr.toLowerCase();
  const own = core.listAccounts().map((a) => a.address.toLowerCase());
  const self = lower === from.toLowerCase();
  const total = valueWei + quote.maxCostWei;
  // The core's prefund check is authoritative: it counts the EntryPoint deposit and this account's sends that may
  // still land. The send itself runs the same check again before signing.
  const fundsProblem = classifyPrefund(quote.prefund);
  const insufficient = fundsProblem !== null;
  // When short, the core's refusal does not report the held amount, so read the pending sends it counted.
  const pendingHeldWei = quote.prefund.ok
    ? quote.prefund.pendingPrefundWei + quote.prefund.pendingValueWei
    : fundsProblem === "insufficient"
      ? await exclusive(() => core.pendingSends(id), "reading pending sends").then((l) => l.reduce((s, p) => s + p.prefundWei + p.valueWei, 0n), () => 0n)
      : 0n;
  // The ERC-20 spender / recipient inside approve/transfer calldata gets the same look-alike check as tx.to.
  // E-01: every party in a decoded token call (spender, recipient, and the holder in transferFrom) gets the look-alike check.
  const erc20 = decodeErc20Call(data);
  const parties = [erc20?.target, erc20?.from].filter((x): x is string => !!x).map((x) => x.toLowerCase());
  const spenderLookalike = parties.some((x) => !known.includes(x) && !own.includes(x) && isLookalike(x, [...known, ...own]));
  // E-01: what this call does to tokens, for the approval window. "unknown" means the wallet cannot tell.
  const tokenCall = await describeTokenCall(from, check.address, data).catch(() => null);
  const reviewId = randomHex(16);
  const expiresAt = Date.now() + REVIEW_TTL_MS;
  reviews.set(reviewId, { params, expiresAt, insufficient, fundsProblem, maxFeePerGasWei: quote.maxFeePerGas.toString(), maxPriorityFeePerGasWei: quote.maxPriorityFeePerGas.toString(), ...(recipient ? { recipient: partyAddr } : {}) });
  return {
    reviewId, from, fromLabel: labelOf(id), to: check.address,
    valueWei: valueWei.toString(), feeWei: quote.maxCostWei.toString(), gasLimit: quote.totalGas.toString(), maxFeePerGasWei: quote.maxFeePerGas.toString(),
    totalWei: total.toString(), balanceWei: balance?.toString() ?? null, insufficient, fundsProblem, pendingHeldWei: pendingHeldWei.toString(), nextLeaf: quote.leaf, expiresAt,
    deploysAccount: quote.deploysAccount, remainingTodayWei: status.deployed ? status.remainingTodayWei.toString() : status.dailyLimitWei.toString(),
    ...(tokenCall ? { tokenCall } : {}),
    warnings: { newRecipient: !self && !known.includes(lower) && !own.includes(lower), contract, self, lookalike: (!self && !known.includes(lower) && !own.includes(lower) && isLookalike(lower, [...known, ...own])) || spenderLookalike },
  };

}


/**
 * E-01: a plain description of a token call for the approval window, read from the calldata and the chain. Returns null
 * for a plain QMS transfer. Balances and allowances come from the token contract; when they can't be read the window
 * says so instead of guessing.
 */
async function describeTokenCall(account: string, to: string, data: Hex): Promise<TokenCallView | null> {
  if (data === "0x" || data.length < 10) return null;
  const selector = data.slice(0, 10).toLowerCase();
  const d = decodeErc20Call(data);
  if (!d) return { kind: "unknown", selector, tokenCallShaped: TOKEN_CALL_SELECTORS.has(selector) };
  const listed = (await walletTokens(await activeAccountId()).catch(() => [...DEFAULT_TOKENS])).find((t) => t.address.toLowerCase() === to.toLowerCase()) ?? null;
  const meta = listed ?? (await fetchTokenMeta(settings.rpcUrl, to).then((m) => ({ address: to, ...m }), () => null));
  const holder = d.kind === "transferFrom" ? d.from! : account;
  const [balance, allowance] = await Promise.all([
    fetchTokenBalances(settings.rpcUrl, holder, [to]).then((b) => b[to.toLowerCase()] ?? null, () => null),
    isAllowanceCall(d) ? policyCall(to, "0xdd62ed3e" + account.slice(2).toLowerCase().padStart(64, "0") + d.target.slice(2).toLowerCase().padStart(64, "0")).then((h) => (h && h.length >= 66 ? BigInt(h.slice(0, 66)).toString() : null), () => null) : Promise.resolve(null),
  ]);
  const bal = balance === null ? null : BigInt(balance);
  // Above the balance, an allowance lets the spender take everything the account holds, now and later.
  const unlimited = d.unlimited || (isAllowanceCall(d) && d.kind !== "setApprovalForAll" && bal !== null && d.amount > bal);
  return {
    kind: d.kind, selector, token: to, symbol: meta ? cleanTokenText(meta.symbol) || "Token" : null, decimals: meta ? meta.decimals : null,
    verified: !!listed && !isUnverifiedToken(to), party: d.target, ...(d.from ? { from: d.from } : {}),
    fromThisAccount: d.kind !== "transferFrom" || d.from!.toLowerCase() === account.toLowerCase(),
    amountRaw: d.kind === "setApprovalForAll" ? null : d.amount.toString(), unlimited, ...(d.approved !== undefined ? { approved: d.approved } : {}),
    balanceRaw: balance, allowanceRaw: allowance,
  };
}

// ---- spending policy: per-token daily caps (PQAccountV2.4) and the allowlist ----------------------------
const POLICY_SELECTORS = {
  version: "0xffa1ad74", tokenDailyLimit: "0xa8a839ed", pendingTokenDailyLimit: "0xf7de838f",
  tokenRemainingToday: "0x45bc2138", allowlistStatus: "0xb183c1e0",
} as const;

async function policyCall(to: string, data: string, onRevert?: () => void): Promise<string | null> {
  try {
    const r = await fetch(settings.rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
      credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return null;
    const body = (await r.json()) as { result?: unknown; error?: { code?: number; message?: string } };
    if (onRevert && body.error && (body.error.code === 3 || /execution reverted|revert/i.test(String(body.error.message ?? "")))) onRevert();
    return typeof body.result === "string" && /^0x[0-9a-fA-F]*$/.test(body.result) ? body.result : null;
  } catch { return null; }
}
const policyWord = (hex: string, i: number): bigint | null => (hex.length >= 2 + 64 * (i + 1) ? BigInt("0x" + hex.slice(2 + 64 * i, 2 + 64 * (i + 1))) : null);
const policyAddressArg = (selector: string, address: string) => selector + address.slice(2).toLowerCase().padStart(64, "0");

function decodeVersionString(hex: string | null): string | null {
  if (!hex || hex.length < 2 + 128) return null;
  const len = Number(policyWord(hex, 1) ?? 0n);
  if (len <= 0 || len > 32 || hex.length < 2 + 128 + len * 2) return null;
  const bytes = Uint8Array.from({ length: len }, (_, i) => parseInt(hex.slice(2 + 128 + i * 2, 4 + 128 + i * 2), 16));
  return new TextDecoder().decode(bytes);
}

async function chainSeconds(): Promise<number | null> {
  try {
    const r = await fetch(settings.rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["latest", false] }),
      credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10_000),
    });
    const body = (await r.json()) as { result?: { timestamp?: string } };
    return body.result?.timestamp ? Number(BigInt(body.result.timestamp)) : null;
  } catch { return null; }
}

async function tokenDecimals(token: string): Promise<number> {
  const known = (await tokenList()).find((t) => t.address.toLowerCase() === token.toLowerCase());
  if (known) return known.decimals;
  try { return (await fetchTokenMeta(settings.rpcUrl, token)).decimals; }
  catch { throw new UserError("BAD_TOKEN", "Couldn't read this token's decimals from the network"); }
}

async function requireTokenCaps(account: string): Promise<void> {
  const version = decodeVersionString(await policyCall(account, POLICY_SELECTORS.version));
  const caps = await policyCall(account, policyAddressArg(POLICY_SELECTORS.tokenDailyLimit, DEFAULT_TOKENS[0]!.address));
  if (!caps || caps === "0x" || (version !== null && Number.parseFloat(version) < 2.4)) {
    throw new UserError("UNSUPPORTED", "This account's contract has no per-token daily caps, so there is nothing to change");
  }
}

const sentView = (res: { txHash?: string | null; userOpHash: string; leaf: number; deployedAccount: boolean; status: "included" | "reverted" | "pending"; warning?: string | null }) =>
  ({ txHash: res.txHash ?? null, userOpHash: res.userOpHash, leaf: res.leaf, deployedAccount: res.deployedAccount, status: res.status, warning: res.warning });

/** E-04: price impact of this trade against a tiny trade on the same path; null when the reference quote can't be read. */
async function swapPriceImpact(from: string, path: string[], rawIn: bigint, amountOut: bigint): Promise<number | null> {
  const refIn = referenceAmount(rawIn);
  if (refIn >= rawIn) return 0;
  try {
    const ref = await fetchSwapQuote(settings.rpcUrl, from, path[0]!, path[path.length - 1]!, refIn, settings.rpcFallbackUrls);
    // The reference must be read on the same route, or the comparison means nothing.
    if (ref.amountOut === null || ref.path.join(",").toLowerCase() !== path.join(",").toLowerCase()) return null;
    return priceImpactBps(rawIn, amountOut, refIn, ref.amountOut);
  } catch { return null; }
}

const handlers: Handlers = {
  getState: () => stateView(),

  async createVault({ password }) {
    if (await core.hasVault()) throw new UserError("VAULT_EXISTS", "A wallet already exists in this browser");
    if (!isAcceptablePassword(password)) throw new UserError("WEAK_PASSPHRASE", "Choose a stronger password");
    await exclusive(async () => {
      await core.createVault(password);
      touch();
      await core.createAccount(FIRST_ACCOUNT_LABEL);
    }, "creating a wallet");
    await afterVaultReady({});
    return stateView();
  },

  async unlock({ password }) {
    if (!(await core.hasVault())) throw new UserError("NO_VAULT", "Create or restore a wallet first");
    // Unlock must not wait on the exclusive queue: a timed-out send can still hold that queue.
    // Concurrent unlocks still serialize so the password-attempt guard stays accurate.
    return withUnlock(async () => {
      const guard = (await ext.get<Guard>("unlockGuard")) ?? { fails: 0, retryAt: 0 };
      if (Date.now() < guard.retryAt) throw new UserError("RATE_LIMITED", `Too many attempts. Try again in ${Math.ceil((guard.retryAt - Date.now()) / 1000)}s`);
      try {
        await core.unlock(password);
        touch();
      } catch (e) {
        if (e instanceof CoreError && e.code === "BAD_PASSPHRASE") {
          const fails = guard.fails + 1;
          const retryAt = fails >= 3 ? Date.now() + Math.min(300_000, 1000 * 2 ** (fails - 2)) : 0;
          await ext.set("unlockGuard", { fails, retryAt });
          throw new UserError("BAD_PASSPHRASE", "Incorrect password");
        }
        throw e;
      }
      await ext.remove("unlockGuard");
      await flushDeferredActivity().catch(() => undefined);
      await publishLateStubs().catch(() => undefined);
      scheduleLateReconcile();
      touch();
      lastReconcile = null;
      prewarm();
      void runWatch();
      return stateView();
    });
  },

  async lock() {
    await lockNow();
    return stateView();
  },

  async activity() {
    return null;
  },

  async listAccounts() {
    const active = await activeAccountId();
    return core.listAccounts().map((a) => ({ id: a.id, label: a.label, address: a.address, active: a.id === active }));
  },

  async createAccount({ label, dailyLimit }) {
    requireUnlocked();
    if (core.listAccounts().length >= MAX_ACCOUNTS) throw new UserError("TOO_MANY_ACCOUNTS", `You can have up to ${MAX_ACCOUNTS} accounts`);
    const limit = parseDailyLimit(dailyLimit);
    const a = await exclusive(() => core.createAccount(label.trim(), limit === undefined ? {} : { dailyLimitWei: limit }), "creating an account");
    await patchMeta({ activeAccountId: a.id });
    return { id: a.id, label: a.label, address: a.address, active: true };
  },

  async getMigration() {
    requireUnlocked();
    const id = await activeAccountId();
    return core.planMigration(id);
  },

  async startMigration(req) {
    requireUnlocked();
    const id = await activeAccountId();
    const plan = await core.planMigration(id);
    if (!plan.toId && !plan.reuseCandidate && core.listAccounts().length >= MAX_ACCOUNTS) throw new UserError("TOO_MANY_ACCOUNTS", `You can have up to ${MAX_ACCOUNTS} accounts`);
    return exclusive(() => core.startMigration(id, { confirm: true, confirmReuse: req.confirmReuse === true }), "starting a migration");
  },

  async migrateStep({ assetId }) {
    requireUnlocked();
    const id = await activeAccountId();
    const deferredKey = await deferredPublicKey();
    const planHint = await core.planMigration(id).catch(() => null);
    const recordMigration = async (plan: { lastSend?: { status: ActivityItem["status"]; txHash?: string | null; userOpHash: string; leaf: number }; fromAddress?: string; toAddress?: string | null; toId?: string | null; assets?: { id: string; kind: string; amountWei: string; token?: string; symbol: string }[] }) => {
      const sent = plan?.lastSend;
      if (!sent) return;
      const asset = planHint?.assets.find((a) => a.id === assetId) ?? plan.assets?.find((a) => a.id === assetId);
      const deploy = asset?.kind === "deploy" && !!plan.toId;
      const token = asset?.kind === "token";
      await writeActivityOrDefer(deploy ? plan.toId! : id, {
        kind: token ? "transfer" : "send", method: "Move to v2.4", classified: true, status: sent.status,
        txHash: sent.txHash ?? null, userOpHash: sent.userOpHash,
        to: (deploy ? plan.fromAddress : plan.toAddress) ?? null,
        valueWei: asset && (asset.kind === "seed" || asset.kind === "native") ? asset.amountWei : "0",
        ...(token ? {
          token: asset!.token ?? null, tokenAmount: asset!.amountWei, symbol: asset!.symbol,
          decimals: [...DEFAULT_TOKENS, ...detectedMeta.values()].find((t: any) => !!asset!.token && String(t.address).toLowerCase() === asset!.token!.toLowerCase())?.decimals ?? null
        } : {}),
        leaf: sent.leaf, at: Date.now()
      }, deferredKey);
    };
    try {
      const plan = await exclusive(() => core.migrateStep(id, assetId, { confirm: true }), "a migration step");
      await recordMigration(plan).catch(() => undefined);
      return plan;
    } catch (e) {
      const asset = planHint?.assets.find((a) => a.id === assetId);
      const deploy = asset?.kind === "deploy" && !!planHint?.toId;
      const pendingItem: ActivityItem = {
        kind: asset?.kind === "token" ? "transfer" : "send", method: "Move to v2.4", classified: true, status: "pending",
        txHash: null, userOpHash: null, to: (deploy ? planHint?.fromAddress : planHint?.toAddress) ?? null,
        valueWei: asset && (asset.kind === "seed" || asset.kind === "native") ? asset.amountWei : "0",
        leaf: null, at: Date.now(),
      };
      await watchTimedOut(e, () => persistTimeoutActivity(deploy ? planHint!.toId! : id, pendingItem, deferredKey), recordMigration);
      throw e;
    }
  },

  async renameAccount({ id, label }) {
    requireUnlocked();
    await exclusive(() => core.renameAccount(id, label.trim()), "renaming an account");
    return null;
  },

  async setDailyLimit({ dailyLimit }) {
    const id = await activeAccountId();
    const meta = await getMeta();
    if (!meta.backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before changing the daily limit");
    const wei = parseDailyLimit(dailyLimit)!;
    const deferredKey = await deferredPublicKey();
    const itemOf = (res: { txHash?: string | null; userOpHash: string; leaf: number; status: ActivityItem["status"] }): ActivityItem =>
      ({ kind: "daily-limit", method: "Update daily limit", classified: true, txHash: res.txHash ?? null, userOpHash: res.userOpHash, to: core.isLocked() ? null : core.getAddress(id), valueWei: "0", leaf: res.leaf, at: Date.now(), status: res.status });
    try {
      const res = await exclusive(() => core.setDailyLimit(id, wei), "updating the daily limit");
      await writeActivityOrDefer(id, itemOf(res), deferredKey);
      return { txHash: res.txHash ?? null, userOpHash: res.userOpHash, leaf: res.leaf, deployedAccount: res.deployedAccount, status: res.status, warning: res.warning };
    } catch (e) {
      await watchTimedOut(e, () => persistTimeoutActivity(id, { kind: "daily-limit", method: "Update daily limit", classified: true, txHash: null, userOpHash: null, to: core.isLocked() ? null : core.getAddress(id), valueWei: "0", leaf: null, at: Date.now(), status: "pending" }, deferredKey), async (lateRes) => { if (lateRes?.userOpHash) await writeActivityOrDefer(id, itemOf(lateRes), deferredKey); });
      throw e;
    }
  },

  async cancelDailyLimitIncrease() {
    const id = await activeAccountId();
    const meta = await getMeta();
    if (!meta.backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before changing the daily limit");
    const deferredKey = await deferredPublicKey();
    const itemOf = (res: { txHash?: string | null; userOpHash: string; leaf: number; status: ActivityItem["status"] }): ActivityItem =>
      ({ kind: "daily-limit", method: "Cancel limit increase", classified: true, txHash: res.txHash ?? null, userOpHash: res.userOpHash, to: core.isLocked() ? null : core.getAddress(id), valueWei: "0", leaf: res.leaf, at: Date.now(), status: res.status });
    try {
      const res = await exclusive(() => core.cancelDailyLimitIncrease(id), "cancelling a daily-limit increase");
      await writeActivityOrDefer(id, itemOf(res), deferredKey);
      return { txHash: res.txHash ?? null, userOpHash: res.userOpHash, leaf: res.leaf, deployedAccount: res.deployedAccount, status: res.status, warning: res.warning };
    } catch (e) {
      await watchTimedOut(e, () => persistTimeoutActivity(id, { kind: "daily-limit", method: "Cancel limit increase", classified: true, txHash: null, userOpHash: null, to: core.isLocked() ? null : core.getAddress(id), valueWei: "0", leaf: null, at: Date.now(), status: "pending" }, deferredKey), async (lateRes) => { if (lateRes?.userOpHash) await writeActivityOrDefer(id, itemOf(lateRes), deferredKey); });
      throw e;
    }
  },


  async getTokenPolicy({ token }) {
    const id = await activeAccountId();
    const account = core.getAddress(id);
    const deployed = (await core.getAccountStatus(id)).deployed;
    if (!deployed) return { supported: false, deployed: false, version: null, limit: null, remainingToday: null, pending: null, chainTime: null };
    const [versionHex, limitHex, pendingHex, remainingHex, chainTime] = await Promise.all([
      policyCall(account, POLICY_SELECTORS.version),
      policyCall(account, policyAddressArg(POLICY_SELECTORS.tokenDailyLimit, token)),
      policyCall(account, policyAddressArg(POLICY_SELECTORS.pendingTokenDailyLimit, token)),
      policyCall(account, policyAddressArg(POLICY_SELECTORS.tokenRemainingToday, token)),
      chainSeconds(),
    ]);
    const version = decodeVersionString(versionHex);
    const limit = limitHex && limitHex !== "0x" ? policyWord(limitHex, 0) : null;
    const supported = limit !== null && !(version !== null && Number.parseFloat(version) < 2.4);
    if (!supported) return { supported: false, deployed: true, version, limit: null, remainingToday: null, pending: null, chainTime };
    const pv = pendingHex ? policyWord(pendingHex, 0) : null;
    const pa = pendingHex ? policyWord(pendingHex, 1) : null;
    const remaining = remainingHex ? policyWord(remainingHex, 0) : null;
    return {
      supported: true, deployed: true, version,
      limit: limit!.toString(), remainingToday: remaining === null ? null : remaining.toString(),
      pending: pv !== null && pa !== null && pa > 0n ? { value: pv.toString(), executeAfter: Number(pa) } : null,
      chainTime,
    };
  },

  async setTokenDailyLimit({ token: requestedToken, limit }) {
    const token = await policyToken(requestedToken);
    const id = await activeAccountId();
    const meta = await getMeta();
    if (!meta.backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before changing token limits");
    await requireTokenCaps(core.getAddress(id));
    const raw = parseTokenAmount(limit, await tokenDecimals(token));
    if (raw === null) throw new UserError("BAD_LIMIT", "Enter a token limit of 0 or more, with no more decimals than the token uses");
    const deferredKey = await deferredPublicKey();
    const itemOf = (res: { txHash?: string | null; userOpHash: string; leaf: number; status: ActivityItem["status"] }): ActivityItem =>
      ({ kind: "daily-limit", method: "Update token limit", classified: true, txHash: res.txHash ?? null, userOpHash: res.userOpHash, to: token, valueWei: "0", leaf: res.leaf, at: Date.now(), status: res.status });
    try {
      const res = await exclusive(() => core.setTokenDailyLimit(id, token, raw), "updating a token limit");
      await writeActivityOrDefer(id, itemOf(res), deferredKey);
      return sentView(res);
    } catch (e) {
      await watchTimedOut(e, () => persistTimeoutActivity(id, { kind: "daily-limit", method: "Update token limit", classified: true, txHash: null, userOpHash: null, to: token, valueWei: "0", leaf: null, at: Date.now(), status: "pending" }, deferredKey), async (lateRes) => { if (lateRes?.userOpHash) await writeActivityOrDefer(id, itemOf(lateRes), deferredKey); });
      throw e;
    }
  },

  async cancelTokenDailyLimitIncrease({ token: requestedToken }) {
    const token = await policyToken(requestedToken);
    const id = await activeAccountId();
    await requireTokenCaps(core.getAddress(id));
    const deferredKey = await deferredPublicKey();
    const itemOf = (res: { txHash?: string | null; userOpHash: string; leaf: number; status: ActivityItem["status"] }): ActivityItem =>
      ({ kind: "daily-limit", method: "Cancel token limit increase", classified: true, txHash: res.txHash ?? null, userOpHash: res.userOpHash, to: token, valueWei: "0", leaf: res.leaf, at: Date.now(), status: res.status });
    try {
      const res = await exclusive(() => core.cancelTokenDailyLimitIncrease(id, token), "cancelling a token-limit increase");
      await writeActivityOrDefer(id, itemOf(res), deferredKey);
      return sentView(res);
    } catch (e) {
      await watchTimedOut(e, () => persistTimeoutActivity(id, { kind: "daily-limit", method: "Cancel token limit increase", classified: true, txHash: null, userOpHash: null, to: token, valueWei: "0", leaf: null, at: Date.now(), status: "pending" }, deferredKey), async (lateRes) => { if (lateRes?.userOpHash) await writeActivityOrDefer(id, itemOf(lateRes), deferredKey); });
      throw e;
    }
  },

  async getAllowlistStatus({ target }) {
    const id = await activeAccountId();
    const account = core.getAddress(id);
    const [hex, chainTime] = await Promise.all([policyCall(account, policyAddressArg(POLICY_SELECTORS.allowlistStatus, target)), chainSeconds()]);
    const allowed = hex ? policyWord(hex, 0) : null;
    const pending = hex ? policyWord(hex, 1) : null;
    if (allowed === null || pending === null) throw new UserError("UNAVAILABLE", "Couldn't read the allowlist from the network");
    return { allowed: allowed !== 0n, pendingAfter: pending > 0n ? Number(pending) : null, chainTime };
  },

  async setAllowlisted({ target, allowed }) {
    const id = await activeAccountId();
    const meta = await getMeta();
    if (!meta.backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before changing the allowlist");
    const deferredKey = await deferredPublicKey();
    const itemOf = (res: { txHash?: string | null; userOpHash: string; leaf: number; status: ActivityItem["status"] }): ActivityItem =>
      ({ kind: "daily-limit", method: allowed ? "Add to allowlist" : "Remove from allowlist", classified: true, txHash: res.txHash ?? null, userOpHash: res.userOpHash, to: target, valueWei: "0", leaf: res.leaf, at: Date.now(), status: res.status });
    try {
      const res = await exclusive(() => core.setAllowlisted(id, target, allowed), "updating the allowlist");
      await writeActivityOrDefer(id, itemOf(res), deferredKey);
      return sentView(res);
    } catch (e) {
      await watchTimedOut(e, () => persistTimeoutActivity(id, { kind: "daily-limit", method: allowed ? "Add to allowlist" : "Remove from allowlist", classified: true, txHash: null, userOpHash: null, to: target, valueWei: "0", leaf: null, at: Date.now(), status: "pending" }, deferredKey), async (lateRes) => { if (lateRes?.userOpHash) await writeActivityOrDefer(id, itemOf(lateRes), deferredKey); });
      throw e;
    }
  },

  async listTokenBalances() {
    return listTokensWithBalances(await activeAccountId());
  },

  async addToken({ address }) {
    const id = await activeAccountId();
    const check = validateAddress(address);
    if (!check.ok) throw new UserError("BAD_ADDRESS", check.error);
    const low = check.address.toLowerCase();
    const existing = DEFAULT_TOKENS.find((t) => t.address.toLowerCase() === low);
    const custom = await readSealed<TokenInfo[]>("tokens", []);
    if (existing || custom.some((t) => t.address.toLowerCase() === low)) throw new UserError("DUPLICATE_TOKEN", "This token is already in your list");
    if (custom.length >= MAX_CUSTOM_TOKENS) throw new UserError("LIMIT", "You can track at most " + MAX_CUSTOM_TOKENS + " custom tokens");
    let meta: { symbol: string; name: string; decimals: number };
    try { meta = await fetchTokenMeta(settings.rpcUrl, check.address); }
    catch (e) { throw new UserError("BAD_TOKEN", e instanceof Error ? e.message : "Couldn't read token metadata from chain"); }
    const entry: TokenInfo = { address: check.address, ...meta, custom: true };
    await core.putAppData("tokens", JSON.stringify([...custom, entry]));
    const bals = await fetchTokenBalances(settings.rpcUrl, core.getAddress(id), [entry.address]);
    return { ...entry, balanceRaw: bals[low] ?? null };
  },

  async removeToken({ address }) {
    const id = await activeAccountId();
    const low = address.toLowerCase();
    const custom = (await readSealed<TokenInfo[]>("tokens", [])).filter((t) => t.address.toLowerCase() !== low);
    await core.putAppData("tokens", JSON.stringify(custom));
    return listTokensWithBalances(id);
  },

  /** ERC-20 transfer from the Send screen: execute(token, 0, transfer(recipient, amount)) through the same review and send path. */
  async reviewTokenSend({ token, to, amount }) {
    const id = await activeAccountId();
    const tokenCheck = validateTokenAddress(token);
    if (!tokenCheck.ok) throw new UserError("BAD_TOKEN", tokenCheck.error);
    const info = (await walletTokens(id)).find((t) => t.address.toLowerCase() === tokenCheck.address.toLowerCase());
    if (!info) throw new UserError("UNKNOWN_TOKEN", "This token isn't in your wallet's token list. Add it by address first.");
    const recipient = validateAddress(to);
    if (!recipient.ok) throw new UserError("BAD_ADDRESS", recipient.error);
    if (recipient.address.toLowerCase() === tokenCheck.address.toLowerCase()) throw new UserError("BAD_ADDRESS", "The recipient is the token contract itself. Tokens sent there can't be recovered.");
    const raw = parseTokenAmount(amount, info.decimals);
    if (raw === null || raw <= 0n) throw new UserError("BAD_AMOUNT", "Enter an amount greater than zero, with no more decimals than " + info.symbol + " uses");
    const from = core.getAddress(id);
    const data = encodeTransfer(recipient.address, raw) as Hex;
    // Check the token balance and daily cap before the bundler estimate: a transfer the token or the account would
    // reject makes the estimate fail, which would otherwise hide the real reason behind a bundler error.
    let balStr = (await fetchTokenBalances(settings.rpcUrl, from, [tokenCheck.address]))[tokenCheck.address.toLowerCase()] ?? null;
    if (balStr === null) balStr = (await fetchTokenBalances(settings.rpcUrl, from, [tokenCheck.address]))[tokenCheck.address.toLowerCase()] ?? null;
    let tokenProblem: string | null = null;
    if (balStr === null) tokenProblem = "Couldn't read this account's " + info.symbol + " balance from the network, so nothing was signed. Try again.";
    else if (BigInt(balStr) < raw) tokenProblem = "Not enough " + info.symbol + " in this account for this amount.";
    let tokenCapWarning: string | null = null;
    if (!tokenProblem) tokenProblem = await tokenCapProblem(from, tokenCheck.address, recipient.address, raw, info.symbol, info.decimals, (w) => { tokenCapWarning = w; });
    const changed = () => new UserError("ACCOUNT_CHANGED", "The active account changed. Review the transaction again.");
    if (await activeAccountId() !== id) throw changed();
    const review = await reviewCall(tokenCheck.address, 0n, data, recipient.address, (e: unknown): never => {
      if (tokenProblem) throw new UserError("TOKEN_BLOCKED", tokenProblem);
      throw e;
    });
    const stored = reviews.get(review.reviewId);
    if (review.from.toLowerCase() !== from.toLowerCase() || await activeAccountId() !== id) {
      reviews.delete(review.reviewId);
      throw changed();
    }
    if (stored) stored.tokenCheck = { address: tokenCheck.address, amount: raw, symbol: info.symbol };
    if (stored && tokenProblem) { stored.insufficient = true; stored.tokenProblem = tokenProblem; }
    return {
      ...review,
      to: recipient.address,
      insufficient: review.insufficient || tokenProblem !== null,
      token: { address: tokenCheck.address, symbol: info.symbol, decimals: info.decimals, amountRaw: raw.toString(), balanceRaw: balStr },
      tokenProblem,
      ...(tokenCapWarning ? { tokenCapWarning } : {}),
    };
  },


  async getSwapQuote({ tokenIn, tokenOut, amount, slippageBps }) {
    const id = await activeAccountId();
    const inInfo = findSwapToken(tokenIn);
    const outInfo = findSwapToken(tokenOut);
    if (!inInfo || !outInfo) throw new UserError("BAD_TOKEN", "Choose from the built-in tokens to swap.");
    if (inInfo.address.toLowerCase() === outInfo.address.toLowerCase()) {
      throw new UserError("SAME_TOKEN", "Choose two different tokens to swap.");
    }
    const rawIn = parseTokenAmount(amount, inInfo.decimals);
    if (rawIn === null || rawIn <= 0n) {
      throw new UserError("BAD_AMOUNT", "Enter an amount greater than zero, with no more decimals than " + inInfo.symbol + " uses.");
    }
    const from = core.getAddress(id);
    let q;
    try {
      q = await fetchSwapQuote(settings.rpcUrl, from, inInfo.address, outInfo.address, rawIn, settings.rpcFallbackUrls);
    } catch (e) {
      console.error("[PQ Wallet] Swap quote failed: " + safeErrorLog(e));
      throw new UserError("RPC_UNAVAILABLE", "The network is busy right now. Please try again in a moment.");
    }
    const routeSymbols = q.path.map((addr) => findSwapToken(addr)?.symbol ?? "Token");
    let problem: string | null = null;
    if (q.balanceIn !== null && q.balanceIn < rawIn) {
      problem = "Not enough " + inInfo.symbol + " in this account for this amount.";
    }
    if (q.amountOut === null) {
      return {
        tokenIn: { address: inInfo.address, symbol: inInfo.symbol, decimals: inInfo.decimals, amountRaw: rawIn.toString(), balanceRaw: q.balanceIn?.toString() ?? null },
        tokenOut: { address: outInfo.address, symbol: outInfo.symbol, decimals: outInfo.decimals, amountOutRaw: null, minOutRaw: null },
        slippageBps,
        path: q.path,
        routeSymbols,
        routeKind: q.routeKind,
        rate: "",
        needsApproval: q.allowance !== null ? needsApproval(q.allowance, rawIn) : true,
        allowanceRaw: q.allowance?.toString() ?? null,
        noLiquidity: true,
        problem: problem ?? "No liquidity or route available for this pair.",
        priceImpactBps: null,
      };
    }
    const minOut = computeMinOut(q.amountOut, slippageBps);
    const rate = formatSwapRate(rawIn, inInfo.decimals, inInfo.symbol, q.amountOut, outInfo.decimals, outInfo.symbol);
    return {
      tokenIn: { address: inInfo.address, symbol: inInfo.symbol, decimals: inInfo.decimals, amountRaw: rawIn.toString(), balanceRaw: q.balanceIn?.toString() ?? null },
      tokenOut: { address: outInfo.address, symbol: outInfo.symbol, decimals: outInfo.decimals, amountOutRaw: q.amountOut.toString(), minOutRaw: minOut.toString() },
      slippageBps,
      path: q.path,
      routeSymbols,
      routeKind: q.routeKind,
      rate,
      needsApproval: q.allowance !== null ? needsApproval(q.allowance, rawIn) : true,
      allowanceRaw: q.allowance?.toString() ?? null,
      noLiquidity: false,
      problem,
      priceImpactBps: await swapPriceImpact(from, q.path, rawIn, q.amountOut),
    };
  },

  async reviewSwap({ tokenIn, tokenOut, amount, slippageBps }) {
    const id = await activeAccountId();
    if (!(await getMeta()).backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before your first swap.");
    const inInfo = findSwapToken(tokenIn);
    const outInfo = findSwapToken(tokenOut);
    if (!inInfo || !outInfo) throw new UserError("BAD_TOKEN", "Choose from the built-in tokens to swap.");
    if (inInfo.address.toLowerCase() === outInfo.address.toLowerCase()) {
      throw new UserError("SAME_TOKEN", "Choose two different tokens to swap.");
    }
    const rawIn = parseTokenAmount(amount, inInfo.decimals);
    if (rawIn === null || rawIn <= 0n) {
      throw new UserError("BAD_AMOUNT", "Enter an amount greater than zero, with no more decimals than " + inInfo.symbol + " uses.");
    }
    const from = core.getAddress(id);
    let q;
    try {
      q = await fetchSwapQuote(settings.rpcUrl, from, inInfo.address, outInfo.address, rawIn, settings.rpcFallbackUrls);
    } catch (e) {
      console.error("[PQ Wallet] Swap quote failed: " + safeErrorLog(e));
      throw new UserError("RPC_UNAVAILABLE", "The network is busy right now. Please try again in a moment.");
    }
    if (q.amountOut === null) {
      throw new UserError("NO_LIQUIDITY", "No liquidity or route available for this pair right now.");
    }
    let tokenProblem: string | null = null;
    if (q.balanceIn === null) {
      tokenProblem = "Couldn't read this account's " + inInfo.symbol + " balance from the network, so nothing was signed. Try again.";
    } else if (q.balanceIn < rawIn) {
      tokenProblem = "Not enough " + inInfo.symbol + " in this account for this swap.";
    }
    let tokenCapWarning: string | null = null;
    if (!tokenProblem) {
      tokenProblem = await tokenCapProblem(from, inInfo.address, QWAP_ROUTER_ADDRESS, rawIn, inInfo.symbol, inInfo.decimals, (w) => { tokenCapWarning = w; });
    }
    const changed = () => new UserError("ACCOUNT_CHANGED", "The active account changed. Review the swap again.");
    if (await activeAccountId() !== id) throw changed();

    const minOut = computeMinOut(q.amountOut, slippageBps);
    if (minOut === 0n) throw new UserError("ZERO_MIN_OUT", "The minimum received would be zero, so slippage would not protect this swap. Increase the amount.");
    const approveNeeded = q.allowance === null || needsApproval(q.allowance, rawIn);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + SWAP_DEADLINE_SECONDS);
    const opTarget = approveNeeded ? inInfo.address : QWAP_ROUTER_ADDRESS;
    const opData: Hex = approveNeeded
      ? encodeApprove(QWAP_ROUTER_ADDRESS, rawIn)
      : encodeSwapExactTokensForTokens({ amountIn: rawIn, amountOutMin: minOut, path: q.path, to: from, deadline });

    const review = await reviewCall(opTarget, 0n, opData, QWAP_ROUTER_ADDRESS, (e: unknown): never => {
      if (tokenProblem) throw new UserError("TOKEN_BLOCKED", tokenProblem);
      throw e;
    });
    if (await activeAccountId() !== id) {
      reviews.delete(review.reviewId);
      throw changed();
    }
    const storedOp = reviews.get(review.reviewId);
    if (storedOp) storedOp.tokenCheck = { address: inInfo.address, amount: rawIn, symbol: inInfo.symbol };
    if (storedOp && tokenProblem) { storedOp.insufficient = true; storedOp.tokenProblem = tokenProblem; }

    const swapReviewId = randomHex(16);
    const insufficient = review.insufficient || tokenProblem !== null;
    swapReviews.set(swapReviewId, {
      accountId: id,
      from,
      opReviewId: review.reviewId,
      needsApproval: approveNeeded,
      tokenIn: inInfo,
      tokenOut: outInfo,
      amountIn: rawIn,
      amountOut: q.amountOut,
      minOut,
      path: q.path,
      expiresAt: review.expiresAt,
      insufficient,
      tokenProblem,
      fundsProblem: review.fundsProblem,
      feeWei: 0n,
      approveFeeWei: 0n,
      priceImpactBps: null,
    });
    const routeSymbols = q.path.map((addr) => findSwapToken(addr)?.symbol ?? "Token");
    const rate = formatSwapRate(rawIn, inInfo.decimals, inInfo.symbol, q.amountOut, outInfo.decimals, outInfo.symbol);
    // When approval is needed, quote the swap step too. Its measured gas floor can be higher than the approve step,
    // so doubling the approve fee can leave the approved maximum short and refuse a swap whose fee did not rise.
    let estFeeWei = review.feeWei;
    let estGasLimit = review.gasLimit;
    if (approveNeeded) {
      const swapData = encodeSwapExactTokensForTokens({ amountIn: rawIn, amountOutMin: minOut, path: q.path, to: from, deadline });
      const swapQuote = await reviewCall(QWAP_ROUTER_ADDRESS, 0n, swapData, QWAP_ROUTER_ADDRESS);
      reviews.delete(swapQuote.reviewId);
      estFeeWei = (BigInt(review.feeWei) + BigInt(swapQuote.feeWei)).toString();
      estGasLimit = (BigInt(review.gasLimit) + BigInt(swapQuote.gasLimit)).toString();
    }
    const storedSwap = swapReviews.get(swapReviewId);
    if (storedSwap) { storedSwap.feeWei = BigInt(estFeeWei); storedSwap.approveFeeWei = approveNeeded ? BigInt(review.feeWei) : 0n; }
    if (storedSwap) storedSwap.priceImpactBps = await swapPriceImpact(from, q.path, rawIn, q.amountOut);
    return {
      swapReviewId,
      fromLabel: review.fromLabel,
      from,
      router: QWAP_ROUTER_ADDRESS,
      tokenIn: { address: inInfo.address, symbol: inInfo.symbol, decimals: inInfo.decimals, amountRaw: rawIn.toString(), balanceRaw: q.balanceIn?.toString() ?? null },
      tokenOut: { address: outInfo.address, symbol: outInfo.symbol, decimals: outInfo.decimals, amountOutRaw: q.amountOut.toString(), minOutRaw: minOut.toString() },
      slippageBps,
      path: q.path,
      routeSymbols,
      routeKind: q.routeKind,
      rate,
      needsApproval: approveNeeded,
      steps: approveNeeded ? 2 : 1,
      feeWei: estFeeWei,
      gasLimit: estGasLimit,
      balanceWei: review.balanceWei,
      insufficient,
      fundsProblem: review.fundsProblem,
      tokenProblem,
      ...(tokenCapWarning ? { tokenCapWarning } : {}),
      nextLeaf: review.nextLeaf,
      expiresAt: review.expiresAt,
      deploysAccount: review.deploysAccount,
      priceImpactBps: swapReviews.get(swapReviewId)?.priceImpactBps ?? null,
    };
  },

  async executeSwap({ swapReviewId }) {
    const id = await activeAccountId();
    if (!(await getMeta()).backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before your first swap.");
    const sr = swapReviews.get(swapReviewId);
    swapReviews.delete(swapReviewId);
    if (!sr || Date.now() > sr.expiresAt) throw new UserError("REVIEW_EXPIRED", "This swap review expired. Review the swap again.");
    if (sr.accountId !== id) throw new UserError("ACCOUNT_CHANGED", "The active account changed. Review the swap again.");
    if (sr.insufficient) {
      if (sr.tokenProblem) throw new UserError("TOKEN_BLOCKED", sr.tokenProblem);
      if (sr.fundsProblem === "unavailable") throw new UserError("FUNDS_UNAVAILABLE", "Balance unavailable. Couldn't read this account's balance from the network, so nothing was signed. Try again.");
      throw new UserError("INSUFFICIENT_FUNDS", "Not enough QMS to cover the network fee.");
    }

    const swapLabel = formatSwapActivityLabel(
      sr.amountIn,
      sr.tokenIn.decimals,
      sr.tokenIn.symbol,
      sr.amountOut,
      sr.tokenOut.decimals,
      sr.tokenOut.symbol,
    );

    const recordSwapLabel = async (txHash: string | null, userOpHash: string, leaf: number, status: "included" | "reverted" | "pending") => {
      if (core.isLocked()) return;
      const list = await readSealed<ActivityItem[]>("activity:" + id, []);
      const idx = list.findIndex((it) => it.userOpHash === userOpHash);
      const swapItem: ActivityItem = {
        kind: "swap",
        method: swapLabel,
        classified: true,
        status,
        txHash,
        userOpHash,
        to: QWAP_ROUTER_ADDRESS,
        valueWei: "0",
        leaf,
        at: Date.now(),
        symbol: sr.tokenIn.symbol,
        decimals: sr.tokenIn.decimals,
        tokenAmount: sr.amountIn.toString(),
        swapOut: { amountRaw: sr.amountOut.toString(), symbol: sr.tokenOut.symbol, decimals: sr.tokenOut.decimals },
      };
      if (idx >= 0) {
        list[idx] = { ...list[idx], ...swapItem };
        await core.putAppData("activity:" + id, JSON.stringify(list.slice(0, 200))).catch(() => undefined);
      } else {
        await recordActivity(id, swapItem).catch(() => undefined);
      }
    };

    if (!sr.needsApproval) {
      const sent = await handlers.send({ type: "send", reviewId: sr.opReviewId });
      await recordSwapLabel(sent.txHash, sent.userOpHash, sent.leaf, sent.status);
      balanceCache.invalidate(id);
      return sent;
    }

    // Step 1: exact ERC-20 approve(QWAP_ROUTER, amountIn)
    const approveSent = await handlers.send({ type: "send", reviewId: sr.opReviewId });
    if (approveSent.status !== "included") {
      balanceCache.invalidate(id);
      return {
        ...approveSent,
        approveTxHash: approveSent.txHash,
        approveLeaf: approveSent.leaf,
        step1Failed: true,
      };
    }

    // Step 2: swapExactTokensForTokens(amountIn, minOut, path, from, deadline)
    try {
      if (await activeAccountId() !== id) {
        throw new UserError("ACCOUNT_CHANGED", "Approval confirmed, but the active account changed before the swap ran.");
      }
      const deadline = BigInt(Math.floor(Date.now() / 1000) + SWAP_DEADLINE_SECONDS);
      const swapData = encodeSwapExactTokensForTokens({
        amountIn: sr.amountIn,
        amountOutMin: sr.minOut,
        path: sr.path,
        to: sr.from,
        deadline,
      });
      const step2Review = await reviewCall(QWAP_ROUTER_ADDRESS, 0n, swapData, QWAP_ROUTER_ADDRESS);
      // E-05: both steps together must stay within the "Network fee (max)" the user approved for this swap.
      const approveFee = sr.approveFeeWei;
      if (approveFee + BigInt(step2Review.feeWei) > sr.feeWei) {
        reviews.delete(step2Review.reviewId);
        throw new UserError("FEE_CHANGED", "The network fee rose, so the swap would cost more than the maximum fee you approved. The swap was not signed. Review the swap again.");
      }
      const swapSent = await handlers.send({ type: "send", reviewId: step2Review.reviewId });
      await recordSwapLabel(swapSent.txHash, swapSent.userOpHash, swapSent.leaf, swapSent.status);
      balanceCache.invalidate(id);
      return {
        ...swapSent,
        approveTxHash: approveSent.txHash,
        approveLeaf: approveSent.leaf,
      };
    } catch (e) {
      const mapped = toError(e);
      const detail = !mapped.ok ? mapped.error.replace(/\s*Nothing was signed\.?/gi, "").trim() : "The swap step failed.";
      throw new UserError("SWAP_INCOMPLETE", "The approval was confirmed, but the swap did not finish. QWAP Router may still be allowed to spend this exact " + sr.tokenIn.symbol + " amount. " + detail);
    }
  },

  async switchAccount({ id }) {
    requireUnlocked();
    if (!core.listAccounts().some((a) => a.id === id)) throw new UserError("UNKNOWN_ACCOUNT", "Account not found");
    reviews.clear();
    swapReviews.clear();
    await patchMeta({ activeAccountId: id });
    prewarm();
    return null;
  },

  async getAccountView() {
    await adoptLandedRotations();
    const id = await activeAccountId();
    const existing = inFlightAccountView.get(id);
    if (existing) return existing;
    const task = (async () => {
      const address = core.getAddress(id);
      const allTokens = await walletTokens(id).catch(() => [...DEFAULT_TOKENS]);
      const [leaf, balSnap, status] = await Promise.all([
        core.getLeafStatus(id),
        balanceCache.refresh(id, () =>
          fetchAccountBalances(settings.rpcUrl, address, allTokens.map((t) => t.address), settings.rpcFallbackUrls),
        ).catch(() => ({ balanceWei: null, tokens: {}, updatedAt: Date.now() })),
        core.getAccountStatus(id).then(statusView, () => null),
      ]);
      return { id, label: labelOf(id), address, balanceWei: balSnap.balanceWei, leaf: leafView(leaf), status };
    })().finally(() => {
      inFlightAccountView.delete(id);
    });
    inFlightAccountView.set(id, task);
    return task;
  },

  async reviewSend({ to, amount }) {
    return reviewCall(to, parseAmount(amount), "0x");
  },

  async send({ reviewId }) {
    const id = await activeAccountId();
    const meta = await getMeta();
    if (!meta.backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before your first send");
    const review = reviews.get(reviewId);
    reviews.delete(reviewId);
    if (!review || Date.now() > review.expiresAt) throw new UserError("REVIEW_EXPIRED", "This review expired. Review the transaction again.");
    if (review.params.accountId !== id) throw new UserError("ACCOUNT_CHANGED", "The active account changed. Review the transaction again.");
    if (review.insufficient) {
      if (review.tokenProblem) throw new UserError("TOKEN_BLOCKED", review.tokenProblem);
      if (review.fundsProblem === "unavailable") throw new UserError("FUNDS_UNAVAILABLE", "Balance unavailable. Couldn't read this account's balance from the network, so nothing was signed. Try again.");
      throw new UserError("INSUFFICIENT_FUNDS", "Not enough QMS to cover the amount, the maximum network fee and any sends still pending");
    }
    let deferredKey: JsonWebKey | null = await deferredPublicKey();
    let res;
    try { touch(); res = await exclusive(async () => {
      if (review.tokenCheck) {
        const tc = review.tokenCheck;
        const account = core.getAddress(review.params.accountId);
        const balance = (await fetchTokenBalances(settings.rpcUrl, account, [tc.address]))[tc.address.toLowerCase()] ?? null;
        if (balance === null) throw new UserError("TOKEN_BLOCKED", "Couldn't read this account's " + tc.symbol + " balance from the network, so nothing was signed. Try again.");
        if (BigInt(balance) < tc.amount) throw new UserError("TOKEN_BLOCKED", "Not enough " + tc.symbol + " in this account for this amount. Nothing was signed. Review the transaction again.");
      }
      deferredKey = await deferredPublicKey();
      // E-05: sign only at or below the fee the user reviewed; a higher price refuses with FEE_CHANGED.
      return core.buildAndSend({ ...review.params, maxFeePerGasWei: review.maxFeePerGasWei, maxPriorityFeePerGasWei: review.maxPriorityFeePerGasWei });
    }, "sending a transaction"); }
    catch (e) {
      const cls = classifyCalldata({ to: review.params.to, valueWei: review.params.valueWei, data: review.params.data, tokens: [...DEFAULT_TOKENS] });
      const pendingItem: ActivityItem = { ...cls, classified: true, status: "pending", txHash: null, userOpHash: null, to: review.params.to, valueWei: review.params.valueWei.toString(), leaf: null, at: Date.now() };
      const to = (review.recipient ?? review.params.to).toLowerCase();
      await watchTimedOut(e, () => persistTimeoutActivity(id, pendingItem, deferredKey, to), async (lateRes) => {
        if (!lateRes?.userOpHash) return;
        const item: ActivityItem = { ...cls, classified: true, status: lateRes.status, txHash: lateRes.txHash ?? null, userOpHash: lateRes.userOpHash, to: review.params.to, valueWei: review.params.valueWei.toString(), leaf: lateRes.leaf, at: Date.now() };
        await writeActivityOrDefer(id, item, deferredKey, lateRes.status === "included" ? to : null);
      });
      if (e instanceof UserError && e.code === "TIMEOUT") {
        throw new UserError("TIMEOUT", "Sending a transaction timed out. The transaction may still land. Check Activity before retrying.");
      }
      // The send failed before anything was signed: the same review can be sent again while it is still valid.
      if (!core.isLocked() && isNothingSigned(e) && Date.now() <= review.expiresAt && !reviews.has(reviewId)) {
        reviews.set(reviewId, review);
        if (e !== null && typeof e === "object") reviewRetryable.add(e);
      }
      throw e;
    }
    let recipientSaved = res.status !== "included";
    let recorded = false;
    const to = (review.recipient ?? review.params.to).toLowerCase();
    if (!core.isLocked()) {
      touch();
      if (res.status === "included") {
        const known = await knownRecipients().catch(() => null);
        if (known && !known.includes(to) && !core.isLocked()) {
          recipientSaved = await core.putAppData("recipients", JSON.stringify([...known, to].slice(-500))).then(() => true, () => false);
        } else if (known && known.includes(to)) recipientSaved = true;
      }
    }
    const cls = classifyCalldata({ to: review.params.to, valueWei: review.params.valueWei, data: review.params.data, tokens: [...detectedMeta.values(), ...(core.isLocked() ? [...DEFAULT_TOKENS] : await tokenList().catch(() => [...DEFAULT_TOKENS]))] });
    const item: ActivityItem = { ...cls, classified: true, status: res.status, txHash: res.txHash ?? null, userOpHash: res.userOpHash, to: review.params.to, valueWei: review.params.valueWei.toString(), leaf: res.leaf, at: Date.now() };
    if (!core.isLocked()) recorded = await recordActivity(id, item).then(() => true, () => false);
    if ((!recorded || !recipientSaved) && deferredKey) {
      await deferActivity(deferredKey, { id, recipient: recipientSaved ? null : to, item }).catch(() => undefined);
    }
    balanceCache.invalidate(id);
    void runWatch([id]);
    return { txHash: res.txHash ?? null, userOpHash: res.userOpHash, leaf: res.leaf, status: res.status, deployedAccount: res.deployedAccount, warning: res.status === "pending" ? res.warning ?? null : null };
  },

  async getActivity() {
    const id = await activeAccountId();
    await publishLateStubs().catch(() => undefined);
    scheduleLateReconcile();
    const own = await readSealed<ActivityItem[]>(activityKey(id), []);
    const incoming = await readSealed<IncomingState>(incomingKey(id), emptyIncoming());
    // Scan in the background; this reply returns what is already saved, so opening Activity never waits on the RPC.
    const addr = core.getAddress(id);
    void refreshIncoming(id, addr);
    void enrichLegacyActivity(id, addr);
    return mergeActivity(own, incoming.items ?? [], await tokenList());
  },

  async exportBackup() {
    requireUnlocked();
    if (!(await core.hasRecoveryPhrase())) throw new UserError("NO_RECOVERY_PHRASE", "Create your 12-word recovery phrase first");
    const blob = await exclusive(() => core.exportBackup(), "exporting a backup");
    touch();
    const stamp = new Date().toISOString().slice(0, 10);
    return { blob, filename: `pq-wallet-backup-${stamp}.json` };
  },

  async newRecoveryPhrase() {
    requireUnlocked();
    if (await core.hasRecoveryPhrase()) throw new UserError("RECOVERY_PHRASE_EXISTS", "This wallet already has a recovery phrase. Show it with your password.");
    const words = await core.createRecoveryPhrase();
    touch();
    return { words: words.split(" ") };
  },

  async revealRecoveryPhrase({ password }) {
    requireUnlocked();
    const words = await exclusive(async () => {
      requireUnlocked();
      const guard = (await ext.get<Guard>("unlockGuard")) ?? { fails: 0, retryAt: 0 };
      if (Date.now() < guard.retryAt) throw new UserError("RATE_LIMITED", `Too many attempts. Try again in ${Math.ceil((guard.retryAt - Date.now()) / 1000)}s`);
      let w: string;
      try {
        w = await core.revealRecoveryPhrase(password);
      } catch (e) {
        if (e instanceof CoreError && e.code === "BAD_PASSPHRASE") {
          const fails = guard.fails + 1;
          await ext.set("unlockGuard", { fails, retryAt: fails >= 3 ? Date.now() + Math.min(300_000, 1000 * 2 ** (fails - 2)) : 0 });
          throw new UserError("BAD_PASSPHRASE", "Incorrect password");
        }
        if (e instanceof CoreError && e.code === "NOT_FOUND") throw new UserError("NO_RECOVERY_PHRASE", "This wallet has no recovery phrase yet. Create one in Backup.");
        throw e;
      }
      await ext.remove("unlockGuard");
      return w;
    }, "revealing the recovery phrase");
    touch();
    return { words: words.split(" ") };
  },

  async confirmBackup() {
    requireUnlocked();
    await patchMeta({ backupDone: true, backupAt: Date.now() });
    return stateView();
  },

  async importBackup({ blob, phrase, password, merge }) {
    const hasVault = await core.hasVault();
    if (hasVault) {
      // QMS-04: the real core merges a backup into the existing vault (nothing is removed). Still require a current
      // backup first, so the combined wallet can always be recovered.
      if (!merge) throw new UserError("VAULT_EXISTS", "A wallet already exists in this browser");
      if (core.isLocked()) throw new UserError("LOCKED", "Unlock the current wallet before adding a backup to it");
      const meta = await getMeta();
      if (!meta.backupDone || core.listAccounts().some((a) => a.backupStale)) throw new UserError("MERGE_BLOCKED", "Download a current backup of this wallet first, then add the other backup");
    }
    let res: Awaited<ReturnType<WalletCore["importBackup"]>>;
    try {
      if (!hasVault && (password === undefined || !isAcceptablePassword(password))) throw new UserError("WEAK_PASSPHRASE", "Choose a stronger password for this device");
      res = await exclusive(() => core.importBackup(blob, phrase, hasVault ? {} : { password }), "adding a backup", { waitMs: deadlines.importQueueWaitMs, runMs: deadlines.restoreMs });
    } catch (e) {
      if (e instanceof CoreError && (e.code === "BAD_BACKUP" || e.code === "BAD_PASSPHRASE")) throw new UserError("BAD_BACKUP", "Wrong recovery phrase, or this isn't a valid wallet backup");
      if (e instanceof UserError && e.code === "TIMEOUT") throw new UserError("TIMEOUT", "Adding a backup timed out. Check the account list: the backup may already have been added. If the wallet is locked, unlock it and try again.");
      throw e;
    }
    reviews.clear();
    // Recovery summary for the owner: one-time keys skipped for safety, proposal / cancel slots blocked.
    const recovery = {
      skippedLeaves: res.imported.reduce((n, x) => n + x.skippedLeaves, 0),
      blockedProposeLeaves: [...new Set(res.imported.flatMap((x) => x.blockedProposeLeaves))].sort((a, b) => a - b),
      blockedCancelLeaves: [...new Set(res.imported.flatMap((x) => x.blockedCancelLeaves))].sort((a, b) => a - b),
    };
    await ext.set("recovery", recovery);
    if (hasVault) { await patchMeta({ restoredAt: Date.now() }); touch(); }
    else await afterVaultReady({ backupDone: true, backupAt: Date.now(), restoredAt: Date.now() });
    return stateView();
  },

  /**
   * LEAF_STATE: this key's one-time-key records are damaged or missing. Rebuild them from this device's stored signed
   * operations and the chain. Never signs.
   */
  async recoverPendingLedger() {
    requireUnlocked();
    const id = await activeAccountId();
    const r = await exclusive(() => core.recoverPendingLedger(id), "recovering pending sends");
    touch();
    return { rebuilt: r.rebuilt, held: r.held, cleared: r.cleared };
  },

  async recoverLeafState() {
    requireUnlocked();
    const id = await activeAccountId();
    const r = await exclusive(() => core.recoverLeafState(id), "recovering key records");
    const out = {
      skippedLeaves: r.keys.reduce((n, k) => n + k.skippedLeaves, 0),
      blockedProposeLeaves: [...new Set(r.keys.flatMap((k) => k.blockedProposeLeaves))].sort((a, b) => a - b),
      blockedCancelLeaves: [...new Set(r.keys.flatMap((k) => k.blockedCancelLeaves))].sort((a, b) => a - b),
    };
    await ext.set("recovery", out);
    touch();
    void runWatch([id]);
    return out;
  },

  async getRotation() {
    await adoptLandedRotations();
    const id = await activeAccountId();
    const [leaf, status] = await Promise.all([core.getLeafStatus(id), core.getAccountStatus(id)]);
    const info = core.listAccounts().find((a) => a.id === id)!;
    const [blocked, gasCaps] = await Promise.all([proposeBlocked(id, status), gasCapsView(id)]);
    return {
      leaf: leafView(leaf), status: statusView(status), pendingKeyPrepared: info.pendingRotation, backupStale: info.backupStale, proposeBlocked: blocked,
      urgency: urgencyOf(leaf), gasCaps, leafStateDamaged: leaf.state !== "ok",
    };
  },

  async executeRotation({ allowNewLeaf }: { allowNewLeaf?: true } = {}) {
    const id = await activeAccountId();
    if (!(await getMeta()).backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before rotating keys");
    const status = await core.getAccountStatus(id);
    if (!status.deployed) throw new UserError("NOT_DEPLOYED", "Make your first send to deploy this account, then rotate its key.");
    const deferredKey = await deferredPublicKey();
    let r;
    try {
      r = await exclusive(async () => {
        await core.planRotation(id);
        return core.executeRotation(id, allowNewLeaf ? { allowNewLeaf: true } : {});
      }, "rotating a key");
    } catch (e) {
      await watchTimedOut(e, () => persistTimeoutActivity(id, { kind: "rotation-proposed", status: "pending", txHash: null, userOpHash: null, to: null, valueWei: "0", leaf: null, at: Date.now() }, deferredKey), async (lateR) => { const item = lateR ? rotationActivityItem(lateR) : null; if (item) await writeActivityOrDefer(id, item, deferredKey); });
      // B-08: with nothing pending, the only key slots a proposal can use are the 8 proposal slots.
      if (e instanceof CoreError && e.code === "KEYS_EXHAUSTED" && status.rotation.phase === "not-proposed") throw new UserError("PROPOSE_BLOCKED", PROPOSE_BLOCKED_TEXT);
      throw e;
    }
    touch();
    void runWatch([id]);
    if (r.send) {
      // finalize-failed is recorded as reverted even when the op was included: the new key did not become active.
      const item = rotationActivityItem(r);
      if (item) await writeActivityOrDefer(id, item, deferredKey);
    }
    const resent = r.send?.rebroadcast === true;
    const message = r.phase === "propose-pending"
      ? "The rotation proposal was submitted, but no receipt arrived yet, so it is not confirmed on chain. Check the rotation status again later. Trying again sends the same signed proposal; it doesn't use another one-time signature while the first can still land."
      : r.phase === "finalize-pending"
      ? "The activation was submitted, but no receipt arrived yet, so the new key is not confirmed active. Check the rotation status again later; don't start another rotation meanwhile."
      : r.phase === "finalize-failed"
      ? "The activation was included, but the new key is not active. It used one of the new key's one-time signatures (leaf " + (r.send?.leaf ?? "?") + "). Check the rotation status and try again."
      : null;
    // finalize-pending: the core has no receipt for the finalize yet. Never shown as success.
    const pending = r.send?.status === "pending" || r.phase === "finalize-pending" || r.phase === "propose-pending";
    // B-06: the core reports "proposed" even when the included proposal is no longer pending (cleared in the same
    // block) or a different key is pending. Never label that as a successful proposal.
    // Core API note: if wallet-core later returns a distinct phase (propose-cleared / foreign-pending), map it here.
    if (r.phase === "proposed" && !pending) {
      const pr = await core.getPendingRotation(id).catch(() => null);
      if (!pr) return { phase: "propose-cleared", txHash: r.txHash ?? null, executeAfter: null, pending: false, resent, message: "Could not confirm on chain that the proposal is pending. Check the rotation status." };
      if (!pr.pending || !pr.isOurs) {
        return {
          phase: "propose-cleared", txHash: r.txHash ?? null, executeAfter: pr.pending ? pr.executeAfter : null, pending: false, resent,
          message: pr.pending
            ? "Your proposal is not the one pending on chain: a different key was proposed. Check the rotation status."
            : "The proposal was included, but no rotation is pending now. It was cancelled, possibly in the same block. Propose again if you still want to rotate.",
        };
      }
    }
    return { phase: r.phase, txHash: r.txHash ?? null, executeAfter: r.executeAfter ?? null, pending, resent, message: withResent(message, resent) };
  },

  async cancelRotation({ allowNewLeaf }: { allowNewLeaf?: true } = {}) {
    const id = await activeAccountId();
    const deferredKey = await deferredPublicKey();
    const itemOf = (res: { status: ActivityItem["status"]; txHash?: string | null; userOpHash: string; leaf: number }): ActivityItem =>
      ({ kind: "rotation-cancelled", status: res.status, txHash: res.txHash ?? null, userOpHash: res.userOpHash, to: null, valueWei: "0", leaf: res.leaf, at: Date.now() });
    try {
      const res = await exclusive(() => core.cancelRotation(id, allowNewLeaf ? { allowNewLeaf: true } : {}), "cancelling a rotation");
      touch();
      await writeActivityOrDefer(id, itemOf(res), deferredKey);
      return cancelOutcome(id, res);
    } catch (e) {
      await watchTimedOut(e, () => persistTimeoutActivity(id, { kind: "rotation-cancelled", status: "pending", txHash: null, userOpHash: null, to: null, valueWei: "0", leaf: null, at: Date.now() }, deferredKey), async (lateRes) => { if (lateRes?.userOpHash) await writeActivityOrDefer(id, itemOf(lateRes), deferredKey); });
      throw e;
    }
  },


  getSecurityAlerts: () => securityAlertsView(),

  async checkSecurity() {
    await runWatch();
    return securityAlertsView();
  },

  async dismissSecurityAlert({ accountId, kind }) {
    requireUnlocked();
    const drop = (st: WatchState) => {
        const w = st[accountId];
        if (w) st[accountId] = kind === "leaf-burn" ? acknowledgeBurn(w) : { ...w, alerts: w.alerts.filter((a) => a.kind !== kind) };
        return st;
      };
    await exclusive(async () => {
      await core.putAppData("watch", JSON.stringify(drop(await readSealed<WatchState>("watch", {}))));
      const snap = await readSnapshot();
      if (snap) { drop(snap.state); await writeSnapshot(snap); }
    }, "dismissing a security alert");
    await clearWatchNotification(accountId, kind);
    return securityAlertsView();
  },

  /** One-click cancel from an alert or notification: same flow as cancelRotation, for the alerted account. */
  async cancelRotationFor({ accountId }) {
    requireUnlocked();
    if (!core.listAccounts().some((a) => a.id === accountId)) throw new UserError("UNKNOWN_ACCOUNT", "Account not found");
    const deferredKey = await deferredPublicKey();
    const itemOf = (res: { status: ActivityItem["status"]; txHash?: string | null; userOpHash: string; leaf: number }): ActivityItem =>
      ({ kind: "rotation-cancelled", status: res.status, txHash: res.txHash ?? null, userOpHash: res.userOpHash, to: null, valueWei: "0", leaf: res.leaf, at: Date.now() });
    try {
      const res = await exclusive(() => core.cancelRotation(accountId), "cancelling a rotation");
      touch();
      await writeActivityOrDefer(accountId, itemOf(res), deferredKey);
      return cancelOutcome(accountId, res);
    } catch (e) {
      await watchTimedOut(e, () => persistTimeoutActivity(accountId, { kind: "rotation-cancelled", status: "pending", txHash: null, userOpHash: null, to: null, valueWei: "0", leaf: null, at: Date.now() }, deferredKey), async (lateRes) => { if (lateRes?.userOpHash) await writeActivityOrDefer(accountId, itemOf(lateRes), deferredKey); });
      throw e;
    }
  },

  async getSettings() {
    return { ...settings };
  },

  async getPendingSends() {
    requireUnlocked();
    const id = await activeAccountId();
    const list = await exclusive(() => core.pendingSends(id), "reading pending sends");
    return { items: list.map((p) => ({ userOpHash: p.userOpHash, leaf: p.leaf, prefundWei: p.prefundWei.toString(), valueWei: p.valueWei.toString(), since: p.since })), lastCheck: pendingCheckView(id) };
  },

  /** R5-1: the active account's key uses on chain that this wallet can't explain (they pause ordinary sends). */
  async getForeignLeafAlert() {
    requireUnlocked();
    const a = await core.getForeignLeafAlert(await activeAccountId());
    return { flagged: [...a.flagged], acknowledged: [...a.acknowledged], unverified: [...(a.unverified ?? [])], rpcDisagreement: (a.rpcDisagreement ?? []).length > 0 };
  },

  /**
   * R5-1: the owner confirms the flagged key uses were their own other device (now wiped). Only the exact list the owner
   * reviewed is acknowledged: if another use appeared meanwhile, nothing is cleared and the list must be reviewed again.
   */
  async acknowledgeForeignLeaves({ leaves }) {
    requireUnlocked();
    const id = await activeAccountId();
    const cleared = await exclusive(async () => {
      const al = await core.getForeignLeafAlert(id);
      const now = [...new Set([...al.flagged, ...(al.unverified ?? [])])].sort((x, y) => x - y);
      const want = [...leaves].sort((x, y) => x - y);
      if (now.length !== want.length || now.some((q, i) => q !== want[i])) throw new UserError("ALERT_CHANGED", "The list of unexplained key uses changed. Review it again before confirming.");
      return core.acknowledgeForeignLeaves(id, want);
    }, "acknowledging foreign key uses");
    touch();
    void runWatch([id]);
    return { cleared };
  },

  /** Stops holding every pending send of the active account against its funds. Only for sends that can no longer land. */
  async releasePendingSends() {
    requireUnlocked();
    const id = await activeAccountId();
    const released = await exclusive(() => core.releasePendingSends(id), "releasing pending sends");
    touch();
    return { released };
  },

  async updateSettings(req) {
    requireUnlocked();
    const next: SettingsView = { ...settings };
    if (req.autoLockMinutes !== undefined) next.autoLockMinutes = req.autoLockMinutes;
    for (const key of ["rpcUrl", "bundlerUrl"] as const) {
      const raw = req[key];
      if (raw === undefined) continue;
      const check = validateServiceUrl(raw);
      if (!check.ok) throw new UserError("BAD_URL", check.error);
      if (!(await chrome.permissions.contains({ origins: [check.pattern] }))) throw new UserError("PERMISSION", "Allow access to that host first");
      next[key] = check.url;
    }
    if (next.rpcUrl !== settings.rpcUrl) {
      const id = await fetchChainId(next.rpcUrl).catch(() => null);
      if (id !== CHAIN_ID) throw new UserError("WRONG_CHAIN", `That RPC is not QMS Testnet 2 (chain ${CHAIN_ID})`);
    }
    if (req.rpcFallbackUrls !== undefined) next.rpcFallbackUrls = await checkedExtraUrls(req.rpcFallbackUrls, next.rpcUrl, "rpc");
    if (req.bundlerUrls !== undefined) next.bundlerUrls = await checkedExtraUrls(req.bundlerUrls, next.bundlerUrl, "bundler");
    if (req.watchAfterRestart !== undefined) next.watchAfterRestart = req.watchAfterRestart;
    const persistChanged = next.watchAfterRestart !== settings.watchAfterRestart;
    if (req.bundlerUrl !== undefined) bundlerUrlCustom = next.bundlerUrl === LEGACY_LOCAL_BUNDLER_URL;
    settings = next;
    await ext.set("settings", bundlerUrlCustom ? { ...next, bundlerUrlCustom: true } : next);
    if (persistChanged) await exclusive(async () => {
      if (!next.watchAfterRestart) await ext.remove(PERSIST_KEY);
      else { const snap = await readSnapshot(); if (snap) await writeSnapshot(snap); }
    }, "updating watch settings");
    touch();
    return { ...settings };
  },

  // ---- sites (EIP-1193) ------------------------------------------------------
  // Only the wallet's own pages send these. A site's request is answered only after one of them approves it here.
  dappGetRequest: ({ requestId }) => dapp.view(requestId),
  dappApprove: ({ requestId, acceptMismatch }) => dapp.approveConnect(requestId, acceptMismatch === true),
  dappReject: ({ requestId }) => dapp.reject(requestId),
  dappReviewTx: ({ requestId }) => dapp.reviewTx(requestId),
  dappSendTx: ({ requestId, reviewId, acceptMismatch }) => dapp.sendTx(requestId, reviewId, acceptMismatch === true),
  async listConnections() {
    const sites = await dapp.listSites();
    return { sites, walletConnect: await wc.list() };
  },
  wcPair: ({ uri }) => { requireUnlocked(); return wc.pair(uri); },
  wcDisconnect: ({ topic }) => wc.disconnect(topic),
  disconnectSite: ({ origin }) => dapp.disconnectSite(origin),
  disconnectAllSites: () => dapp.disconnectAllSites(),
};

const dapp = createDappHost({
  isLocked: () => core.isLocked(),
  async activeAccount() {
    if (core.isLocked()) return null;
    const id = await activeAccountId();
    return { address: core.getAddress(id), label: labelOf(id) };
  },
  readSites: () => readSealed<SiteGrant[]>("dapp-sites", []),
  writeSites: (sites) => core.putAppData("dapp-sites", JSON.stringify(sites)),
  reviewCall: (tx) => reviewCall(tx.to, tx.valueWei, tx.data),
  // The exact send path of the Send screen: backup gate, review expiry, funds and every R5 safety check, no override.
  send: (reviewId) => handlers.send({ type: "send", reviewId }),
  rpcUrl: () => settings.rpcUrl,
});
chrome.windows?.onRemoved?.addListener((windowId) => dapp.onWindowRemoved(windowId));

const wc = createWcHost({
  host: dapp,
  activeAddress: async () => (core.isLocked() ? null : core.getAddress(await activeAccountId())),
  getActive: async () => (await ext.get<boolean>("wcActive")) === true,
  setActive: (v) => ext.set("wcActive", v),
  answers: createWcAnswerStore(new ChromeStorageAdapter(chrome.storage.session, "ext:"), ext),
});
const OFFSCREEN_URL = chrome.runtime.getURL("offscreen.html");


// ---- R-01 security watch ------------------------------------------------------
// While unlocked, the per-account baseline and alerts live in the encrypted sidecar ("watch"). For checks while locked,
// a snapshot (addresses, counters, prepared-key public values, alerts) is kept in chrome.storage.session. R5: with
// watchAfterRestart on (default), a label-free copy also goes to local storage so the locked watch survives a browser
// restart (see watchPersist.ts). It never holds key material, labels, amounts, recipients or history.
const WATCH_ALARM = "qms-security-watch";
const WATCH_PERIOD_MIN = 5;
const SNAPSHOT_KEY = "watchSnapshot";
const PERSIST_KEY = "watchPersist";
/** foreignSeen of the run in progress, saved with the snapshot. */
let foreignSeenRun: Record<string, ForeignSeen | null> = {};
const session = () => chrome.storage.session;
const watchChainReader = watchChain;

/**
 * R4-11: a finalize that was reported finalize-pending can land later without this wallet seeing its receipt. The core
 * then still treats the old key as active, so the watch would compare against a stale epoch and the send review would
 * refuse with KEYS_EXHAUSTED. Adopt the landed key first: syncRotation only promotes a later chain key this wallet
 * holds, and changes nothing when the chain key is foreign (that stays a key-changed alert).
 */
async function adoptLandedRotations() {
  if (core.isLocked()) return;
  for (const a of core.listAccounts()) {
    try {
      const [leaf, status] = await Promise.all([core.getLeafStatus(a.id), core.getAccountStatus(a.id)]);
      if (status.deployed && status.keyHeld && status.epoch > leaf.epoch) await exclusive(() => core.syncRotation(a.id), "syncing a landed rotation");
    } catch { /* chain unreachable: the watch reports it */ }
  }
}

async function localAccounts(): Promise<LocalAccount[]> {
  const out: LocalAccount[] = [];
  await adoptLandedRotations();
  for (const a of core.listAccounts()) {
    const [leaf, status] = await Promise.all([core.getLeafStatus(a.id), core.getAccountStatus(a.id)]);
    // The core decides whether the on-chain pending key is this wallet's planned key (isOurs). Read-only: never creates keys.
    const pr = status.deployed ? await core.getPendingRotation(a.id).catch(() => null) : null;
    const pendingKey: LocalAccount["pendingKey"] = pr?.isOurs && pr.I && pr.root ? { I: pr.I.toLowerCase(), root: pr.root.toLowerCase() } : null;
    out.push({ id: a.id, label: a.label, address: a.address, epoch: leaf.epoch, localNext: leaf.used, pendingKey, keyHeld: status.keyHeld,
      // B-04: keyHeld only means something once the account is deployed. A chain key identifier of all zeros is not a
      // real chain state; only then does a leaf record for the chain root on this device count as "held" (test chains).
      // A real key someone else activated has a non-zero I and a root this wallet never created, so it is still foreign.
      keyHeldKnown: status.deployed && (status.keyHeld || !(await chainKeyUnidentified(await watchChainReader.readAccount(a.address).catch(() => null)))),
    });
  }
  return out;
}

async function readSnapshot(): Promise<WatchSnapshot | null> {
  const s = (await session().get(SNAPSHOT_KEY))[SNAPSHOT_KEY] as WatchSnapshot | undefined;
  if (s) return s;
  await ready;
  if (!settings.watchAfterRestart) return null;
  // After a browser restart: rebuild from the label-free local copy (malformed copies are ignored, fail closed).
  const restored = fromPersisted(await ext.get(PERSIST_KEY));
  if (restored) await session().set({ [SNAPSHOT_KEY]: restored });
  return restored;
}

async function writeSnapshot(snap: WatchSnapshot) {
  await session().set({ [SNAPSHOT_KEY]: snap });
  if (settings.watchAfterRestart) await ext.set(PERSIST_KEY, toPersisted(snap));
  await showBadge(Object.values(snap.state).flatMap((w) => w.alerts), snap.untrusted);
}

async function showBadge(alerts: SecurityAlert[], untrusted = false) {
  const b = badgeFor(alerts, untrusted);
  try {
    await chrome.action.setBadgeText({ text: b.text });
    if (b.text) await chrome.action.setBadgeBackgroundColor({ color: b.color });
    await chrome.action.setTitle({ title: b.text ? "PQ Wallet: security alert" : "PQ Wallet" });
  } catch { /* no toolbar */ }
}

async function saveWatch(state: WatchState, accounts: LocalAccount[], notified: string[], checkedAt: number) {
  await core.putAppData("watch", JSON.stringify(state));
  const snap: WatchSnapshot = { state, accounts: accounts.map(({ id, label, address, pendingKey }) => ({ id, label, address, pendingKey })), notified, checkedAt, foreignSeen: foreignSeenRun };
  await writeSnapshot(snap);
}

async function notifyNew(alerts: SecurityAlert[], notified: string[]): Promise<string[]> {
  const live = new Set(alerts.map(alertKey));
  const keep = notified.filter((k) => live.has(k));
  for (const a of alerts) {
    const k = alertKey(a);
    if (keep.includes(k)) continue;
    keep.push(k);
    const left = timeLeft(a.executeAfter, a.chainTime, Date.now(), Date.now());
    const title = a.kind === "foreign-rotation" ? (a.unconfirmed ? "Key change pending: unlock to confirm it's yours" : "Key change you didn't start") : a.kind === "leaf-unverified" ? "Couldn't verify recent key use" : a.kind === "leaf-burn" ? "Your key may be in use elsewhere" : a.kind === "watch-degraded" ? "Security check can't reach the network" : "Your account's signing key changed";
    const message = a.kind === "foreign-rotation" && a.unconfirmed
      ? a.label + ": a new signing key is pending. The wallet is locked, so it can't confirm this is the rotation you started. Unlock to check; if you didn't start it, cancel it" + (left !== null ? " within " + formatDuration(left) : "") + "."
      : a.kind === "leaf-unverified"
      ? a.label + ": " + (a.extraUses > 0 ? a.extraUses + " key use(s) on chain couldn't be matched to this wallet" : "the key-use check was incomplete") + ", because the network's transaction history couldn't be read completely. This isn't proof of a problem. Add a backup RPC in Settings if it continues."
      : a.kind === "foreign-rotation"
      ? a.label + ": someone proposed a new signing key. " + (isHalfPending(a) ? "It is recorded but its delay has not started; cancel it and propose your own key." : "Cancel it before it activates" + (left !== null ? " (in " + formatDuration(left) + ")" : "") + ".")
      : a.kind === "leaf-burn"
        ? a.label + ": the chain shows " + a.extraUses + " more key use(s) than this device signed. Cancel any pending rotation and rotate to a fresh key from a clean device."
        : a.kind === "watch-degraded"
          ? a.label + ": the security watch failed " + a.extraUses + " checks in a row, so new key changes or key use elsewhere may not be detected. Check your connection and the RPC setting."
          : a.label + ": a key this wallet does not hold is now active. Move funds from a clean device if you can.";
    try {
      await chrome.notifications.create("qms-watch:" + a.accountId + ":" + a.kind, {
        type: "basic", iconUrl: chrome.runtime.getURL("icons/icon-128.png"), title, message, priority: 2, requireInteraction: true,
        ...(a.kind === "foreign-rotation" ? { buttons: [{ title: "Cancel this rotation" }] } : {}),
      });
    } catch { /* notifications disabled by the OS */ }
  }
  return keep;
}

interface CheckTarget { id: string; label: string; address: string; epoch: number; pendingKey: LocalAccount["pendingKey"]; local?: LocalAccount; trusted?: boolean }

/**
 * One account check. B-03: the account state (with the pending rotation) is read first and on its own, so the
 * foreign-rotation alert is evaluated even when the 1,024-leaf scan fails. Returns whether every read succeeded.
 */
async function checkAccount(t: CheckTarget, prev: AccountWatch | undefined, locked: boolean, now: number): Promise<{ watch: AccountWatch; ok: boolean; seen: ForeignSeen | null | undefined }> {
  let acct: WatchAccountState | null;
  try {
    acct = await watchChainReader.readAccount(t.address);
  } catch (e) {
    console.warn("watch read failed", String((e as Error)?.message ?? e));
    return { watch: noteFailure(prev, t, now), ok: false, seen: undefined };
  }
  if (!acct) return { watch: evaluateAccount({ local: t.local ?? { ...t, localNext: 0 }, chain: null, prev, now }), ok: true, seen: null };
  let used: number[] | undefined;
  let scanFailed = false;
  try {
    used = acct.leavesUsed > 0 ? await watchChainReader.readLeaves(t.address, acct.epoch) : [];
  } catch (e) {
    scanFailed = true;
    console.warn("watch leaf scan failed", String((e as Error)?.message ?? e));
  }
  const chain: WatchChainState = withLeaves(acct, used);
  const local: LocalAccount = t.local ?? { ...t, address: t.address, localNext: prev?.baseline?.localNext ?? 0 };
  let signed: SignedLeaves | null = null;
  let keyMismatch = false;
  let usageChain = chain;
  if (!scanFailed && !locked) {
    // Unlocked: the core's read-only leaf usage report is the source of truth for signed-set accounting.
    try {
      const u = await core.getLeafUsage(t.id);
      // R5: the core's attribution: foreign only on complete evidence, unverified when logs or records are incomplete.
      signed = { known: true, leaves: u.signedHere, epoch: u.epoch, foreign: u.foreign, unverified: u.unverified, incomplete: !u.attributed };
      usageChain = { ...chain, usedLeaves: u.usedOnChain, highestUsed: u.usedOnChain.length ? Math.max(...u.usedOnChain) : -1 };
    } catch (e) {
      if ((e as { code?: string })?.code === "KEY_MISMATCH") {
        // The chain trusts a key this wallet does not hold: key-changed. Test chains with a zero I are the exception.
        signed = await readSignedLeaves(acct.root);
        keyMismatch = !(chainKeyIdMissing(acct) && signed.known);
      } else {
        scanFailed = true;
        console.warn("watch leaf usage failed", String((e as Error)?.message ?? e));
      }
    }
  } else if (!scanFailed) {
    // Locked: the core has no session, so read the same leaf records from storage.
    signed = await readSignedLeaves(acct.root);
    // R5: the core's attributeLeaves, the same rule the unlocked check uses. A used leaf this wallet never bound is
    // foreign; a bound one is ours only if the UserOp that landed on it carries the userOpHash this wallet bound. When the
    // logs cannot be read (or have no event for a used leaf) the leaf is unverified (amber), never foreign or safe.
    // Logs are only needed for leaves this wallet bound, so they are read only then.
    if (used) {
      const s = signed;
      let landed: LandedUserOp[] | null = [];
      if (s.known && used.some((q) => s.leaves.includes(q))) {
        try { landed = await watchChainReader.readLandedUserOps(t.address); } catch (e) {
          landed = null;
          console.warn("watch landed UserOp read failed", String((e as Error)?.message ?? e));
        }
      }
      const bound: Record<number, string> | null = s.known && s.hashes ? s.hashes : null;
      const a = attributeLeaves({ epoch: acct.epoch, usedOnChain: used, signed: bound, landed, leavesUsed: acct.leavesUsed });
      signed = { ...s, foreign: a.foreign, unverified: a.unverified, incomplete: !a.complete };
    }
  }
  let watch = locked
    ? evaluateLocked(prev, usageChain, t, now, signed, scanFailed, t.trusted !== false)
    : evaluateAccount({ local, chain: usageChain, prev, now, signed, scanFailed, keyMismatch });
  if (scanFailed) watch = noteFailure(watch, t, now);
  const foreign = isForeignPending(acct.pending, t);
  const seen: ForeignSeen | null | undefined = acct.pending && foreign ? { root: acct.pending.root, executeAfter: acct.pending.executeAfter, since: now } : null;
  return { watch, ok: !scanFailed, seen };
}

let watchRun: Promise<void> | null = null;
/**
 * Runs the security watch. The argument is kept for call-site compatibility; nothing is re-baselined after this
 * device signs, because only leaves in this wallet's signed set are ever explained (B-01).
 */
function runWatch(_signedIds: string[] = []): Promise<void> {
  const run = async () => {
    await ready;
    const now = Date.now();
    let allOk = true;
    const seenBefore = (await readSnapshot())?.foreignSeen ?? {};
    foreignSeenRun = { ...seenBefore };
    const renotify: string[] = [];
    const track = (id: string, seen: ForeignSeen | null | undefined) => {
      if (seen === undefined) return;
      const before = seenBefore[id];
      // B-05: a foreign proposal that follows a check with none pending is a new event, even with the same executeAfter.
      if (seen && (!before || before.root.toLowerCase() !== seen.root.toLowerCase())) renotify.push(id);
      foreignSeenRun[id] = seen;
    };
    if (!core.isLocked()) {
      const accounts = await localAccounts();
      const state = await readSealed<WatchState>("watch", {});
      const snap = await readSnapshot();
      // Carry over alerts raised while locked (a dismissal is written to both stores, so nothing dismissed returns).
      // R5: from an unverified on-disk copy only its alerts are carried (they can only add warnings); its baseline and
      // burn dismissal are ignored in favour of the vault's own record.
      if (snap) for (const [id, w] of Object.entries(snap.state)) {
        if (!state[id]) { state[id] = snap.untrusted ? { baseline: null, alerts: w.alerts, burnAck: null } : w; continue; }
        if (w.alerts.length) {
          const have = new Set(state[id]!.alerts.map((a) => a.kind));
          state[id] = { ...state[id]!, alerts: [...state[id]!.alerts, ...w.alerts.filter((a) => !have.has(a.kind))], burnAck: (snap.untrusted ? null : w.burnAck) ?? state[id]!.burnAck ?? null };
        }
      }
      // Alerts raised from the restart copy name accounts by address; put this wallet's labels back.
      Object.assign(state, relabel(state, Object.fromEntries(accounts.map((x) => [x.id, x.label]))));
      for (const local of accounts) {
        const r = await checkAccount({ ...local }, state[local.id], false, now);
        state[local.id] = r.watch;
        if (!r.ok) allOk = false;
        track(local.id, r.seen);
      }
      const alerts = Object.values(state).flatMap((w) => w.alerts);
      const prevNotified = (snap?.notified ?? []).filter((k) => !renotify.some((id) => k.startsWith(id + ":foreign-rotation:")));
      const notified = await notifyNew(alerts, prevNotified);
      const checkedAt = allOk ? Date.now() : snap?.checkedAt ?? 0;
      await exclusive(() => saveWatch(state, accounts, notified, checkedAt), "saving the security watch");
      return;
    }
    const snap = await readSnapshot();
    if (!snap) return;
    for (const a of snap.accounts) {
      const r = await checkAccount({ ...a, epoch: snap.state[a.id]?.baseline?.epoch ?? 0, trusted: !snap.untrusted }, snap.state[a.id], true, now);
      snap.state[a.id] = r.watch;
      if (!r.ok) allOk = false;
      track(a.id, r.seen);
    }
    const prevNotified = snap.notified.filter((k) => !renotify.some((id) => k.startsWith(id + ":foreign-rotation:")));
    snap.notified = await notifyNew(Object.values(snap.state).flatMap((w) => w.alerts), prevNotified);
    if (allOk) snap.checkedAt = Date.now();
    snap.foreignSeen = foreignSeenRun;
    await writeSnapshot(snap);
  };
  watchRun = (watchRun ?? Promise.resolve()).then(run, run).catch((e) => { console.warn("watch run failed", String(e?.message ?? e)); });
  return watchRun;
}
/** Drops this account's foreign-rotation notification memory so the next sighting notifies again (B-05). */
async function forgetForeignNotification(id: string) {
  const snap = await readSnapshot();
  if (!snap) return;
  snap.notified = snap.notified.filter((k) => !k.startsWith(id + ":foreign-rotation:"));
  if (snap.foreignSeen) snap.foreignSeen[id] = null;
  await writeSnapshot(snap);
  await clearWatchNotification(id, "foreign-rotation");
}
/** B-05: after a cancel, re-read the chain; a re-proposal (possibly in the same block) must not be reported as "cancelled". */
function withResent(message: string | null, resent: boolean): string | null {
  if (!resent) return message;
  return [message, "This sent your earlier signed request again unchanged, so no new one-time signature was used."].filter(Boolean).join(" ");
}

async function cancelOutcome(id: string, res: { status: string; txHash?: string | null; rebroadcast?: boolean }): Promise<RotationStepView> {
  await forgetForeignNotification(id);
  void runWatch([id]);
  const resent = res.rebroadcast === true;
  const base = { txHash: res.txHash ?? null, executeAfter: null, pending: res.status === "pending", resent };
  if (res.status === "pending") {
    return { phase: "cancelled", ...base, message: withResent("The cancel was submitted, but no receipt arrived yet. Check the rotation status again later; cancelling again resends the same signed cancel instead of using another one-time signature.", resent) };
  }
  const pr = await core.getPendingRotation(id).catch(() => null);
  if (!pr) return { phase: "cancelled", ...base, message: "Could not re-check the chain after the cancel. Check the rotation status before relying on it." };
  if (pr.pending) {
    return {
      phase: "cancelled-but-repending", ...base, executeAfter: pr.executeAfter,
      message: pr.isOurs
        ? "The cancel landed, but a rotation is pending again on chain."
        : "The cancel landed, but a new key change that this wallet did not propose is pending again. Cancel it now.",
    };
  }
  return { phase: "cancelled", ...base, message: null };
}

async function securityAlertsView() {
  const locked = core.isLocked();
  const snap = await readSnapshot();
  const state = locked ? snap?.state ?? {} : { ...(await readSealed<WatchState>("watch", {})), ...(snap?.state ?? {}) };
  const alerts = Object.values(state).flatMap((w: AccountWatch) => w.alerts);
  return { alerts, checkedAt: snap?.checkedAt ?? null, locked, watching: !!snap, verified: !snap?.untrusted };
}

async function clearWatchNotification(accountId: string, kind: string) {
  try { await chrome.notifications.clear("qms-watch:" + accountId + ":" + kind); } catch { /* none */ }
}

function scheduleWatch(delayInMinutes = WATCH_PERIOD_MIN) {
  void chrome.alarms.create(WATCH_ALARM, { periodInMinutes: WATCH_PERIOD_MIN, delayInMinutes });
}
/** Every service-worker start: re-arm the alarm if the browser dropped it, and show the badge for alerts on record. */
function scheduleReconcile() {
  void chrome.alarms.create(RECONCILE_ALARM, { periodInMinutes: RECONCILE_PERIOD_MIN, delayInMinutes: RECONCILE_PERIOD_MIN });
}
async function onWake() {
  try {
    const a = await chrome.alarms.get(WATCH_ALARM);
    if (!a || a.periodInMinutes !== WATCH_PERIOD_MIN) scheduleWatch(1);
  } catch { scheduleWatch(1); }
  try {
    const r = await chrome.alarms.get(RECONCILE_ALARM);
    if (!r || r.periodInMinutes !== RECONCILE_PERIOD_MIN) scheduleReconcile();
  } catch { scheduleReconcile(); }
  void chrome.alarms.create(WC_ALARM, { periodInMinutes: 1 });
  void wc.keepAlive();
  const snap = await readSnapshot().catch(() => null);
  if (snap) await showBadge(Object.values(snap.state).flatMap((w) => w.alerts), snap.untrusted);
  if (!core.isLocked()) {
    void publishLateStubs().catch(() => undefined);
    scheduleLateReconcile();
  }
}
void onWake();
chrome.runtime.onInstalled.addListener(() => scheduleWatch());
// Browser start: alarms may not survive a restart, so re-arm, and check right away from the restart copy (locked).
chrome.runtime.onStartup.addListener(() => { scheduleWatch(); void runWatch(); if (!core.isLocked()) { void publishLateStubs().catch(() => undefined); scheduleLateReconcile(); } });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WATCH_ALARM) void runWatch();
  // Runs only while unlocked; never counts as activity for the auto-lock.
  else if (alarm.name === RECONCILE_ALARM) void reconcilePending();
  // Keeps the WalletConnect offscreen page open while sessions exist (it reconnects to the relay if it was closed).
  else if (alarm.name === WC_ALARM) void wc.keepAlive();
});

async function openWallet(accountId: string, action: "cancel" | "review") {
  await session().set({ watchIntent: { accountId, action } });
  const url = chrome.runtime.getURL("popup.html");
  try { await chrome.action.openPopup(); } catch { await chrome.tabs.create({ url }); }
}
chrome.notifications.onButtonClicked.addListener((nid, btn) => {
  const [, accountId, kind] = nid.split(":");
  if (!nid.startsWith("qms-watch:") || !accountId) return;
  void clearWatchNotification(accountId, kind ?? "");
  void openWallet(accountId, btn === 0 && kind === "foreign-rotation" ? "cancel" : "review");
});
chrome.notifications.onClicked.addListener((nid) => {
  const [, accountId, kind] = nid.split(":");
  if (!nid.startsWith("qms-watch:") || !accountId) return;
  void clearWatchNotification(accountId, kind ?? "");
  void openWallet(accountId, "review");
});

// Passive reads (polling) never count as activity for the auto-lock.
const PASSIVE = new Set<Request["type"]>(["dappGetRequest", "listConnections", "getState", "getAccountView", "getActivity", "listAccounts", "getSettings", "getRotation", "getSecurityAlerts", "checkSecurity", "getPendingSends", "getForeignLeafAlert"]);

/** After these, connected sites get accountsChanged (the active account changed, or the wallet locked or unlocked). */
const ACCOUNT_EVENTS = new Set<Request["type"]>(["unlock", "lock", "switchAccount", "createAccount", "createVault", "importBackup"]);

let inFlightRequests = 0;
let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
function pingKeepAlive() {
  try { void chrome.runtime.getPlatformInfo(); } catch { /* tests or a torn-down worker */ }
  try { void chrome.storage.session.get("qms-keepalive"); } catch { /* same */ }
}
function beginRequest() {
  inFlightRequests += 1;
  if (inFlightRequests === 1) {
    pingKeepAlive();
    keepAliveTimer = setInterval(pingKeepAlive, deadlines.keepAliveMs);
  }
}
function endRequest() {
  inFlightRequests = Math.max(0, inFlightRequests - 1);
  if (inFlightRequests === 0 && keepAliveTimer !== undefined) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = undefined;
  }
}

async function handle(req: Request): Promise<unknown> {
  beginRequest();
  try {
    await ready;
    await enforceIdle();
    if (!PASSIVE.has(req.type) && req.type !== "lock" && !core.isLocked()) touch();
    const result = await (handlers[req.type] as (r: Request) => Promise<unknown>)(req);
    if (!PASSIVE.has(req.type) && req.type !== "lock" && !core.isLocked()) touch();
    if (ACCOUNT_EVENTS.has(req.type)) { void dapp.notifyAccounts(); void wc.onAccountsChanged(); }
    return result;
  } finally {
    endRequest();
  }
}

/** Errors after which the background put the consumed review back, so the UI may keep showing Sign & send. */
const reviewRetryable = new WeakSet<object>();

function toError(e: unknown, requestType?: Request["type"]): Response {
  const again = e !== null && typeof e === "object" && reviewRetryable.has(e) ? { reviewKept: true as const } : {};
  if (e instanceof UserError || e instanceof DappUserError) return { ok: false, code: e.code, error: e.message, ...again };
  if (e instanceof CoreError) { const d = describeCoreError(e.code, e.message); return { ok: false, code: d.code, error: d.message, ...again }; }
  console.error("[PQ Wallet] Unexpected error" + (requestType ? " in " + requestType : "") + ": " + safeErrorLog(e));
  const mapped = mapUnexpectedError(e, requestType);
  if (mapped) return { ok: false, ...mapped, ...again };
  return { ok: false, code: "INTERNAL", error: "The wallet ran into an unexpected error. Please try again.", ...again };
}


chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  // The WalletConnect offscreen page forwards app proposals and requests; they are answered only after approval.
  if (sender.id === chrome.runtime.id && sender.url === OFFSCREEN_URL) return wc.onOffscreen(message, sendResponse);
  if (!isTrustedSender(sender)) return false;
  const req = parseRequest(message);
  if (!req) {
    sendResponse({ ok: false, code: "BAD_REQUEST", error: "Invalid request" } satisfies Response);
    return false;
  }
  handle(req).then(
    (data) => sendResponse({ ok: true, data } satisfies Response),
    (e) => sendResponse(toError(e, req.type)),
  );
  return true;
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") void chrome.tabs.create({ url: chrome.runtime.getURL("onboarding.html") });
});

export type { Hex };
