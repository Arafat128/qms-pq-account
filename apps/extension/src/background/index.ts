import { CoreError, createChainReader, createWalletCore, type AccountStatus, type Hex, type LeafStatus } from "../core";
import { fetchChainId } from "../core/chain";
import { CHAIN_ID, DEFAULT_AUTO_LOCK_MINUTES, DEFAULT_BUNDLER_URL, DEFAULT_RPC_URL, KDF_PORT, MAX_ACCOUNTS, MAX_DAILY_LIMIT_WEI, REVIEW_TTL_MS } from "../shared/constants";
import { describeCoreError } from "../shared/coreErrors";
import {
  parseRequest, type ActivityItem, type LeafView, type Request, type Response, type ResponseMap, type SettingsView, type StateView, type StatusView,
} from "../shared/messages";
import { isAcceptablePassphrase } from "../shared/passphrase";
import { parseAmount, validateAddress, validateServiceUrl } from "../shared/validate";
import { ChromeStorageAdapter } from "./storageAdapter";
import { createWatchChain } from "../core/watchChain";
import { alertKey, evaluateAccount, isHalfPending, evaluateLocked, formatDuration, timeLeft, type AccountWatch, type LocalAccount, type SecurityAlert, type WatchState } from "./watch";

class UserError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

// Plaintext metadata holds no addresses, labels, amounts or history (QMS-05): those live in the encrypted vault or its sidecar.
interface Meta { backupDone: boolean; backupAt: number | null; activeAccountId: string | null; restoredAt: number | null }
interface Guard { fails: number; retryAt: number }
interface SendParams { accountId: string; to: Hex; valueWei: bigint; data: Hex }
interface PendingReview { params: SendParams; expiresAt: number; insufficient: boolean }

const DEFAULT_SETTINGS: SettingsView = { autoLockMinutes: DEFAULT_AUTO_LOCK_MINUTES, rpcUrl: DEFAULT_RPC_URL, bundlerUrl: DEFAULT_BUNDLER_URL };
const EMPTY_META: Meta = { backupDone: false, backupAt: null, activeAccountId: null, restoredAt: null };
const ACTIVITY_LIMIT = 200;
const FIRST_ACCOUNT_LABEL = "Main";

const ext = new ChromeStorageAdapter(chrome.storage.local, "ext:");
let settings: SettingsView = { ...DEFAULT_SETTINGS };
const network = () => ({ chainId: CHAIN_ID, rpcUrl: settings.rpcUrl, bundlerUrl: settings.bundlerUrl });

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
  if (port.name !== KDF_PORT || port.sender?.id !== chrome.runtime.id) { port.disconnect(); return; }
  kdfPorts.add(port);
  port.onDisconnect.addListener(() => kdfPorts.delete(port));
});
const kdfProgress = () => (kdf.fraction < 1 && Date.now() - kdf.at < 3000 ? Math.max(0, Math.min(1, kdf.fraction)) : null);

const deps = { storage: new ChromeStorageAdapter(chrome.storage.local, "core:"), network, onKdfProgress };
const core = createWalletCore(deps);
const chain = createChainReader(deps);
const watchChain = createWatchChain(network);
const reviews = new Map<string, PendingReview>();

const ready = (async () => {
  const saved = await ext.get<Partial<SettingsView>>("settings");
  if (saved) settings = { ...DEFAULT_SETTINGS, ...saved };
})();

// Serialises every state-changing core call (the core also locks per account and per key).
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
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
    restoredDevice: hasVault && meta.restoredAt !== null,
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

async function recordActivity(accountId: string, item: ActivityItem) {
  const list = await readSealed<ActivityItem[]>(activityKey(accountId), []);
  await core.putAppData(activityKey(accountId), JSON.stringify([item, ...list].slice(0, ACTIVITY_LIMIT)));
}

const leafView = (l: LeafStatus): LeafView => ({ used: l.used, total: l.total, warn: l.warn, remaining: l.remaining, mustRotate: l.mustRotate });
const statusView = (s: AccountStatus): StatusView => ({
  deployed: s.deployed, dailyLimitWei: s.dailyLimitWei.toString(), remainingTodayWei: s.remainingTodayWei.toString(), keyHeld: s.keyHeld,
  rotation: { phase: s.rotation.phase, executeAfter: s.rotation.executeAfter ?? null, chainTime: s.rotation.chainTime },
});

function parseDailyLimit(raw: string | undefined): bigint | undefined {
  if (raw === undefined) return undefined;
  const wei = parseAmount(raw);
  if (wei === null || wei <= 0n || wei > MAX_DAILY_LIMIT_WEI) throw new UserError("BAD_LIMIT", "Enter a daily limit above 0 and at most 1,000,000 QMS");
  return wei;
}

async function afterVaultReady(patch: Partial<Meta>) {
  await putMeta({ ...EMPTY_META, ...patch, activeAccountId: core.listAccounts()[0]?.id ?? null });
  touch();
}

// ---- handlers ----------------------------------------------------------------
type Handlers = { [K in Request["type"]]: (req: Extract<Request, { type: K }>) => Promise<ResponseMap[K]> };

const handlers: Handlers = {
  getState: () => stateView(),

  async createVault({ passphrase }) {
    if (await core.hasVault()) throw new UserError("VAULT_EXISTS", "A wallet already exists in this browser");
    if (!isAcceptablePassphrase(passphrase)) throw new UserError("WEAK_PASSPHRASE", "Choose a stronger passphrase");
    await exclusive(async () => {
      await core.createVault(passphrase);
      touch();
      await core.createAccount(FIRST_ACCOUNT_LABEL);
    });
    await afterVaultReady({});
    return stateView();
  },

  async unlock({ passphrase }) {
    if (!(await core.hasVault())) throw new UserError("NO_VAULT", "Create or restore a wallet first");
    const guard = (await ext.get<Guard>("unlockGuard")) ?? { fails: 0, retryAt: 0 };
    if (Date.now() < guard.retryAt) throw new UserError("RATE_LIMITED", `Too many attempts. Try again in ${Math.ceil((guard.retryAt - Date.now()) / 1000)}s`);
    try {
      await exclusive(async () => { await core.unlock(passphrase); touch(); });
    } catch (e) {
      if (e instanceof CoreError && e.code === "BAD_PASSPHRASE") {
        const fails = guard.fails + 1;
        const retryAt = fails >= 3 ? Date.now() + Math.min(300_000, 1000 * 2 ** (fails - 2)) : 0;
        await ext.set("unlockGuard", { fails, retryAt });
        throw new UserError("BAD_PASSPHRASE", "Incorrect passphrase");
      }
      throw e;
    }
    await ext.remove("unlockGuard");
    touch();
    void runWatch();
    return stateView();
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
    const a = await exclusive(() => core.createAccount(label.trim(), limit === undefined ? {} : { dailyLimitWei: limit }));
    await patchMeta({ activeAccountId: a.id });
    return { id: a.id, label: a.label, address: a.address, active: true };
  },

  async renameAccount({ id, label }) {
    requireUnlocked();
    await exclusive(() => core.renameAccount(id, label.trim()));
    return null;
  },

  async switchAccount({ id }) {
    requireUnlocked();
    if (!core.listAccounts().some((a) => a.id === id)) throw new UserError("UNKNOWN_ACCOUNT", "Account not found");
    reviews.clear();
    await patchMeta({ activeAccountId: id });
    return null;
  },

  async getAccountView() {
    const id = await activeAccountId();
    const address = core.getAddress(id);
    const [leaf, balanceWei, status] = await Promise.all([
      core.getLeafStatus(id),
      chain.getBalance(address).then((b) => b.toString(), () => null),
      core.getAccountStatus(id).then(statusView, () => null),
    ]);
    return { id, label: labelOf(id), address, balanceWei, leaf: leafView(leaf), status };
  },

  async reviewSend({ to, amount }) {
    const id = await activeAccountId();
    if (!(await getMeta()).backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before your first send");
    const check = validateAddress(to);
    if (!check.ok) throw new UserError("BAD_ADDRESS", check.error);
    const valueWei = parseAmount(amount);
    if (valueWei === null || valueWei <= 0n) throw new UserError("BAD_AMOUNT", "Enter an amount greater than zero");
    const from = core.getAddress(id);
    const [leaf, status, known] = await Promise.all([core.getLeafStatus(id), core.getAccountStatus(id), knownRecipients()]);
    if (leaf.mustRotate) throw new CoreError("KEYS_EXHAUSTED", "ordinary leaves used up");
    if (status.rotation.phase === "foreign-pending" || status.rotation.phase === "foreign-half-pending") throw new CoreError("ROTATION_PENDING_FOREIGN", "foreign rotation pending");
    if (!status.keyHeld) throw new CoreError("KEY_MISMATCH", "chain key not held");
    const params: SendParams = { accountId: id, to: check.address, valueWei, data: "0x" };
    const [balance, quote, contract] = await Promise.all([
      chain.getBalance(from).catch(() => null),
      exclusive(() => core.estimate(params)),
      chain.isContract(check.address).catch(() => false),
    ]);
    const lower = check.address.toLowerCase();
    const own = core.listAccounts().map((a) => a.address.toLowerCase());
    const self = lower === from.toLowerCase();
    const total = valueWei + quote.maxCostWei;
    const insufficient = balance !== null && total > balance;
    const reviewId = randomHex(16);
    const expiresAt = Date.now() + REVIEW_TTL_MS;
    reviews.set(reviewId, { params, expiresAt, insufficient });
    return {
      reviewId, from, fromLabel: labelOf(id), to: check.address,
      valueWei: valueWei.toString(), feeWei: quote.maxCostWei.toString(), gasLimit: quote.totalGas.toString(), maxFeePerGasWei: quote.maxFeePerGas.toString(),
      totalWei: total.toString(), balanceWei: balance?.toString() ?? null, insufficient, nextLeaf: quote.leaf, expiresAt,
      deploysAccount: quote.deploysAccount, remainingTodayWei: status.deployed ? status.remainingTodayWei.toString() : status.dailyLimitWei.toString(),
      warnings: { newRecipient: !self && !known.includes(lower) && !own.includes(lower), contract, self },
    };
  },

  async send({ reviewId }) {
    const id = await activeAccountId();
    const meta = await getMeta();
    if (!meta.backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before your first send");
    const review = reviews.get(reviewId);
    reviews.delete(reviewId);
    if (!review || Date.now() > review.expiresAt) throw new UserError("REVIEW_EXPIRED", "This review expired. Review the transaction again.");
    if (review.params.accountId !== id) throw new UserError("ACCOUNT_CHANGED", "The active account changed. Review the transaction again.");
    if (review.insufficient) throw new UserError("INSUFFICIENT_FUNDS", "Not enough QMS to cover the amount and the maximum network fee");
    const res = await exclusive(() => core.buildAndSend(review.params));
    touch();
    const to = review.params.to.toLowerCase();
    if (res.status === "included") {
      const known = await knownRecipients();
      if (!known.includes(to)) await core.putAppData("recipients", JSON.stringify([...known, to].slice(-500)));
    }
    void runWatch([id]);
    await recordActivity(id, { kind: "send", status: res.status, txHash: res.txHash ?? null, userOpHash: res.userOpHash, to: review.params.to, valueWei: review.params.valueWei.toString(), leaf: res.leaf, at: Date.now() });
    return { txHash: res.txHash ?? null, userOpHash: res.userOpHash, leaf: res.leaf, status: res.status, deployedAccount: res.deployedAccount };
  },

  async getActivity() {
    const id = await activeAccountId();
    return readSealed<ActivityItem[]>(activityKey(id), []);
  },

  async exportBackup({ passphrase }) {
    requireUnlocked();
    if (!isAcceptablePassphrase(passphrase)) throw new UserError("WEAK_PASSPHRASE", "Choose a stronger backup passphrase");
    const blob = await exclusive(() => core.exportBackup(passphrase));
    touch();
    const stamp = new Date().toISOString().slice(0, 10);
    return { blob, filename: `qms-wallet-backup-${stamp}.json` };
  },

  async confirmBackup() {
    requireUnlocked();
    await patchMeta({ backupDone: true, backupAt: Date.now() });
    return stateView();
  },

  async importBackup({ blob, passphrase, merge }) {
    const hasVault = await core.hasVault();
    if (hasVault) {
      // QMS-04: the real core merges a backup into the existing vault (nothing is removed). Still require a current
      // backup first, so the combined wallet can always be recovered.
      if (!merge) throw new UserError("VAULT_EXISTS", "A wallet already exists in this browser");
      if (core.isLocked()) throw new UserError("LOCKED", "Unlock the current wallet before adding a backup to it");
      const meta = await getMeta();
      if (!meta.backupDone || core.listAccounts().some((a) => a.backupStale)) throw new UserError("MERGE_BLOCKED", "Download a current backup of this wallet first, then add the other backup");
    }
    try {
      await exclusive(() => core.importBackup(blob, passphrase));
    } catch (e) {
      if (e instanceof CoreError && (e.code === "BAD_BACKUP" || e.code === "BAD_PASSPHRASE")) throw new UserError("BAD_BACKUP", "Wrong passphrase, or this isn't a valid wallet backup");
      throw e;
    }
    reviews.clear();
    if (hasVault) { await patchMeta({ restoredAt: Date.now() }); touch(); }
    else await afterVaultReady({ backupDone: true, backupAt: Date.now(), restoredAt: Date.now() });
    return stateView();
  },

  async getRotation() {
    const id = await activeAccountId();
    const [leaf, status] = await Promise.all([core.getLeafStatus(id), core.getAccountStatus(id)]);
    const info = core.listAccounts().find((a) => a.id === id)!;
    return { leaf: leafView(leaf), status: statusView(status), pendingKeyPrepared: info.pendingRotation, backupStale: info.backupStale };
  },

  async executeRotation() {
    const id = await activeAccountId();
    if (!(await getMeta()).backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before rotating keys");
    const status = await core.getAccountStatus(id);
    if (!status.deployed) throw new UserError("NOT_DEPLOYED", "Make your first send to deploy this account, then rotate its key.");
    const r = await exclusive(async () => {
      await core.planRotation(id);
      return core.executeRotation(id);
    });
    touch();
    void runWatch([id]);
    if (r.send) {
      // finalize-failed is recorded as reverted even when the op was included: the new key did not become active.
      const status = r.phase === "finalize-failed" ? "reverted" : r.send.status;
      await recordActivity(id, { kind: r.phase === "proposed" || r.phase === "half-pending" ? "rotation-proposed" : "rotation", status, txHash: r.txHash ?? null, userOpHash: r.userOpHash ?? null, to: null, valueWei: "0", leaf: r.send.leaf, at: Date.now() });
    }
    const message = r.phase === "finalize-failed"
      ? "The activation was included, but the new key is not active. It used one of the new key's one-time signatures (leaf " + (r.send?.leaf ?? "?") + "). Check the rotation status and try again."
      : null;
    return { phase: r.phase, txHash: r.txHash ?? null, executeAfter: r.executeAfter ?? null, pending: r.send?.status === "pending", message };
  },

  async cancelRotation() {
    const id = await activeAccountId();
    const res = await exclusive(() => core.cancelRotation(id));
    touch();
    void runWatch([id]);
    await recordActivity(id, { kind: "rotation-cancelled", status: res.status, txHash: res.txHash ?? null, userOpHash: res.userOpHash, to: null, valueWei: "0", leaf: res.leaf, at: Date.now() });
    return { phase: "cancelled", txHash: res.txHash ?? null, executeAfter: null, pending: res.status === "pending", message: null };
  },

  getSecurityAlerts: () => securityAlertsView(),

  async checkSecurity() {
    await runWatch();
    return securityAlertsView();
  },

  async dismissSecurityAlert({ accountId, kind }) {
    requireUnlocked();
    const drop = (st: WatchState) => { const w = st[accountId]; if (w) st[accountId] = { ...w, alerts: w.alerts.filter((a) => a.kind !== kind) }; return st; };
    await exclusive(async () => {
      await core.putAppData("watch", JSON.stringify(drop(await readSealed<WatchState>("watch", {}))));
      const snap = await readSnapshot();
      if (snap) { drop(snap.state); await session().set({ [SNAPSHOT_KEY]: snap }); }
    });
    await clearWatchNotification(accountId, kind);
    return securityAlertsView();
  },

  /** One-click cancel from an alert or notification: same flow as cancelRotation, for the alerted account. */
  async cancelRotationFor({ accountId }) {
    requireUnlocked();
    if (!core.listAccounts().some((a) => a.id === accountId)) throw new UserError("UNKNOWN_ACCOUNT", "Account not found");
    const res = await exclusive(() => core.cancelRotation(accountId));
    touch();
    void runWatch([accountId]);
    await recordActivity(accountId, { kind: "rotation-cancelled", status: res.status, txHash: res.txHash ?? null, userOpHash: res.userOpHash, to: null, valueWei: "0", leaf: res.leaf, at: Date.now() });
    return { phase: "cancelled", txHash: res.txHash ?? null, executeAfter: null, pending: res.status === "pending", message: null };
  },

  async getSettings() {
    return { ...settings };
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
    settings = next;
    await ext.set("settings", next);
    touch();
    return { ...settings };
  },
};


// ---- R-01 security watch ------------------------------------------------------
// While unlocked, the per-account baseline and alerts live in the encrypted sidecar ("watch"). For checks while locked,
// a snapshot (addresses, counters, prepared-key public values, alerts) is kept only in chrome.storage.session: memory
// only, cleared when the browser closes, never written to disk. Nothing about accounts goes into plaintext local storage.
const WATCH_ALARM = "qms-security-watch";
const WATCH_PERIOD_MIN = 5;
const SNAPSHOT_KEY = "watchSnapshot";
interface WatchSnapshot { state: WatchState; accounts: { id: string; label: string; address: string; pendingKey: LocalAccount["pendingKey"] }[]; notified: string[]; checkedAt: number }
const session = () => chrome.storage.session;
const watchChainReader = watchChain;

async function localAccounts(): Promise<LocalAccount[]> {
  const out: LocalAccount[] = [];
  for (const a of core.listAccounts()) {
    const [leaf, status] = await Promise.all([core.getLeafStatus(a.id), core.getAccountStatus(a.id)]);
    // The core decides whether the on-chain pending key is this wallet's planned key (isOurs). Read-only: never creates keys.
    const pr = status.deployed ? await core.getPendingRotation(a.id).catch(() => null) : null;
    const pendingKey: LocalAccount["pendingKey"] = pr?.isOurs && pr.I && pr.root ? { I: pr.I.toLowerCase(), root: pr.root.toLowerCase() } : null;
    out.push({ id: a.id, label: a.label, address: a.address, epoch: leaf.epoch, localNext: leaf.used, pendingKey });
  }
  return out;
}

async function readSnapshot(): Promise<WatchSnapshot | null> {
  return ((await session().get(SNAPSHOT_KEY))[SNAPSHOT_KEY] as WatchSnapshot | undefined) ?? null;
}

async function saveWatch(state: WatchState, accounts: LocalAccount[], notified: string[]) {
  await core.putAppData("watch", JSON.stringify(state));
  const snap: WatchSnapshot = { state, accounts: accounts.map(({ id, label, address, pendingKey }) => ({ id, label, address, pendingKey })), notified, checkedAt: Date.now() };
  await session().set({ [SNAPSHOT_KEY]: snap });
}

async function notifyNew(alerts: SecurityAlert[], notified: string[]): Promise<string[]> {
  const live = new Set(alerts.map(alertKey));
  const keep = notified.filter((k) => live.has(k));
  for (const a of alerts) {
    const k = alertKey(a);
    if (keep.includes(k)) continue;
    keep.push(k);
    const left = timeLeft(a.executeAfter, a.chainTime, Date.now(), Date.now());
    const title = a.kind === "foreign-rotation" ? "Key change you didn't start" : a.kind === "leaf-burn" ? "Your key may be in use elsewhere" : "Your account's signing key changed";
    const message = a.kind === "foreign-rotation"
      ? a.label + ": someone proposed a new signing key. " + (isHalfPending(a) ? "It is recorded but its delay has not started; cancel it and propose your own key." : "Cancel it before it activates" + (left !== null ? " (in " + formatDuration(left) + ")" : "") + ".")
      : a.kind === "leaf-burn"
        ? a.label + ": the chain shows " + a.extraUses + " more key use(s) than this device signed. Cancel any pending rotation and rotate to a fresh key from a clean device."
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

let watchRun: Promise<void> | null = null;
/** rebaseIds: accounts this device just signed with; their own progress is folded into the baseline. */
function runWatch(rebaseIds: string[] = []): Promise<void> {
  const run = async () => {
    await ready;
    if (!core.isLocked()) {
      const accounts = await localAccounts();
      const state = await readSealed<WatchState>("watch", {});
      const snap = await readSnapshot();
      // Carry over alerts raised while locked.
      if (snap) for (const [id, w] of Object.entries(snap.state)) if (state[id] && w.alerts.length) state[id] = { ...state[id]!, alerts: w.alerts };
      for (const local of accounts) {
        const chainState = await watchChainReader.read(local.address, local.epoch).catch((e) => { console.warn("watch read failed", String(e?.message ?? e)); return undefined; });
        if (chainState === undefined) continue;
        state[local.id] = evaluateAccount({ local, chain: chainState, prev: state[local.id], now: Date.now(), rebase: rebaseIds.includes(local.id) });
      }
      const alerts = Object.values(state).flatMap((w) => w.alerts);
      const notified = await notifyNew(alerts, snap?.notified ?? []);
      await exclusive(() => saveWatch(state, accounts, notified));
      return;
    }
    const snap = await readSnapshot();
    if (!snap) return;
    for (const a of snap.accounts) {
      const chainState = await watchChainReader.read(a.address, snap.state[a.id]?.baseline?.epoch ?? 0).catch(() => undefined);
      if (chainState === undefined) continue;
      snap.state[a.id] = evaluateLocked(snap.state[a.id], chainState, a, Date.now());
    }
    snap.notified = await notifyNew(Object.values(snap.state).flatMap((w) => w.alerts), snap.notified);
    snap.checkedAt = Date.now();
    await session().set({ [SNAPSHOT_KEY]: snap });
  };
  watchRun = (watchRun ?? Promise.resolve()).then(run, run).catch((e) => { console.warn("watch run failed", String(e?.message ?? e)); });
  return watchRun;
}

async function securityAlertsView() {
  const locked = core.isLocked();
  const snap = await readSnapshot();
  const state = locked ? snap?.state ?? {} : { ...(await readSealed<WatchState>("watch", {})), ...(snap?.state ?? {}) };
  const alerts = Object.values(state).flatMap((w: AccountWatch) => w.alerts);
  return { alerts, checkedAt: snap?.checkedAt ?? null, locked, watching: !!snap };
}

async function clearWatchNotification(accountId: string, kind: string) {
  try { await chrome.notifications.clear("qms-watch:" + accountId + ":" + kind); } catch { /* none */ }
}

function scheduleWatch() {
  void chrome.alarms.create(WATCH_ALARM, { periodInMinutes: WATCH_PERIOD_MIN, delayInMinutes: WATCH_PERIOD_MIN });
}
chrome.runtime.onInstalled.addListener(() => scheduleWatch());
chrome.runtime.onStartup.addListener(() => scheduleWatch());
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === WATCH_ALARM) void runWatch(); });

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
const PASSIVE = new Set<Request["type"]>(["getState", "getAccountView", "getActivity", "listAccounts", "getSettings", "getRotation", "getSecurityAlerts", "checkSecurity"]);

async function handle(req: Request): Promise<unknown> {
  await ready;
  await enforceIdle();
  const result = await (handlers[req.type] as (r: Request) => Promise<unknown>)(req);
  if (!PASSIVE.has(req.type) && req.type !== "lock" && !core.isLocked()) touch();
  return result;
}

function toError(e: unknown): Response {
  if (e instanceof UserError) return { ok: false, code: e.code, error: e.message };
  if (e instanceof CoreError) { const d = describeCoreError(e.code, e.message); return { ok: false, code: d.code, error: d.message }; }
  return { ok: false, code: "INTERNAL", error: "Something went wrong. Please try again." };
}

const EXTENSION_ORIGIN = new URL(chrome.runtime.getURL("")).origin;
const UI_PAGES = ["popup.html", "onboarding.html"].map((p) => chrome.runtime.getURL(p));

function isTrustedSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id || typeof sender.url !== "string") return false;
  if (sender.origin !== undefined && sender.origin !== EXTENSION_ORIGIN) return false;
  const page = sender.url.split(/[?#]/)[0];
  return UI_PAGES.includes(page ?? "");
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (!isTrustedSender(sender)) return false;
  const req = parseRequest(message);
  if (!req) {
    sendResponse({ ok: false, code: "BAD_REQUEST", error: "Invalid request" } satisfies Response);
    return false;
  }
  handle(req).then(
    (data) => sendResponse({ ok: true, data } satisfies Response),
    (e) => sendResponse(toError(e)),
  );
  return true;
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") void chrome.tabs.create({ url: chrome.runtime.getURL("onboarding.html") });
});

export type { Hex };
