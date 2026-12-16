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
    if (status.rotation.phase === "foreign-pending") throw new CoreError("ROTATION_PENDING_FOREIGN", "foreign rotation pending");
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
    if (r.phase !== "waiting") {
      await recordActivity(id, { kind: r.phase === "proposed" ? "rotation-proposed" : "rotation", status: r.send?.status, txHash: r.txHash ?? null, userOpHash: r.userOpHash ?? null, to: null, valueWei: "0", leaf: r.send?.leaf ?? null, at: Date.now() });
    }
    return { phase: r.phase, txHash: r.txHash ?? null, executeAfter: r.executeAfter ?? null };
  },

  async cancelRotation() {
    const id = await activeAccountId();
    const res = await exclusive(() => core.cancelRotation(id));
    touch();
    await recordActivity(id, { kind: "rotation-cancelled", status: res.status, txHash: res.txHash ?? null, userOpHash: res.userOpHash, to: null, valueWei: "0", leaf: res.leaf, at: Date.now() });
    return { phase: "cancelled", txHash: res.txHash ?? null, executeAfter: null };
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

// Passive reads (polling) never count as activity for the auto-lock.
const PASSIVE = new Set<Request["type"]>(["getState", "getAccountView", "getActivity", "listAccounts", "getSettings", "getRotation"]);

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
