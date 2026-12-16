import { createChainReader, createWalletCore, CoreError, type Hex, type SendParams } from "../core";
import { fetchChainId } from "../core/chain";
import { CHAIN_ID, DEFAULT_AUTO_LOCK_MINUTES, DEFAULT_BUNDLER_URL, DEFAULT_RPC_URL, GAS_LIMIT_FALLBACK, MAX_ACCOUNTS, REVIEW_TTL_MS } from "../shared/constants";
import { parseRequest, type ActivityItem, type Request, type Response, type ResponseMap, type SettingsView, type StateView } from "../shared/messages";
import { isAcceptablePassphrase } from "../shared/passphrase";
import { parseAmount, validateAddress, validateServiceUrl } from "../shared/validate";
import { ChromeStorageAdapter } from "./storageAdapter";

class UserError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

interface Meta { vaultCreated: boolean; backupDone: boolean; backupStale: boolean; backupAt: number | null; activeAccountId: string | null; labels: Record<string, string>; knownRecipients: string[] }
interface Guard { fails: number; retryAt: number }
interface PendingReview { params: SendParams; expiresAt: number; insufficient: boolean }

const DEFAULT_SETTINGS: SettingsView = { autoLockMinutes: DEFAULT_AUTO_LOCK_MINUTES, rpcUrl: DEFAULT_RPC_URL, bundlerUrl: DEFAULT_BUNDLER_URL };
const EMPTY_META: Meta = { vaultCreated: false, backupDone: false, backupStale: false, backupAt: null, activeAccountId: null, labels: {}, knownRecipients: [] };
const ACTIVITY_LIMIT = 200;

const ext = new ChromeStorageAdapter(chrome.storage.local, "ext:");
let settings: SettingsView = { ...DEFAULT_SETTINGS };
const network = () => ({ chainId: CHAIN_ID, rpcUrl: settings.rpcUrl, bundlerUrl: settings.bundlerUrl });
const deps = { storage: new ChromeStorageAdapter(chrome.storage.local, "core:"), network };
const core = createWalletCore(deps);
const chain = createChainReader(deps);
const reviews = new Map<string, PendingReview>();

const ready = (async () => {
  const saved = await ext.get<Partial<SettingsView>>("settings");
  if (saved) settings = { ...DEFAULT_SETTINGS, ...saved };
})();

// Serialises every state-changing core call so two sends can never race for the same one-time key.
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

// ---- auto-lock ---------------------------------------------------------------
let lastActivity = 0;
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
  await core.lock();
}
async function enforceIdle() {
  if (core.isLocked()) return;
  if (Date.now() - lastActivity >= idleLimitMs()) await lockNow();
  else scheduleLock();
}

// ---- helpers -----------------------------------------------------------------
const getMeta = async (): Promise<Meta> => ({ ...EMPTY_META, ...(await ext.get<Partial<Meta>>("meta")) });
const putMeta = (m: Meta) => ext.set("meta", m);
const randomHex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

function requireUnlocked() {
  if (core.isLocked()) throw new UserError("LOCKED", "Your wallet is locked");
}

async function stateView(): Promise<StateView> {
  const meta = await getMeta();
  const guard = await ext.get<Guard>("unlockGuard");
  return {
    hasVault: meta.vaultCreated,
    locked: core.isLocked(),
    backupDone: meta.backupDone,
    backupStale: meta.backupDone && meta.backupStale,
    backupAt: meta.backupAt,
    activeAccountId: core.isLocked() ? null : meta.activeAccountId,
    autoLockMinutes: settings.autoLockMinutes,
    unlockRetryAt: guard?.retryAt ?? 0,
  };
}

async function activeAccountId(): Promise<string> {
  requireUnlocked();
  const [meta, accounts] = await Promise.all([getMeta(), core.listAccounts()]);
  const found = accounts.find((a) => a.id === meta.activeAccountId) ?? accounts[0];
  if (!found) throw new UserError("NO_ACCOUNT", "No account found");
  if (found.id !== meta.activeAccountId) await putMeta({ ...meta, activeAccountId: found.id });
  return found.id;
}

async function labelFor(id: string, fallback: string) {
  return (await getMeta()).labels[id] ?? fallback;
}

async function recordActivity(accountId: string, item: ActivityItem) {
  const key = `activity:${accountId}`;
  const list = (await ext.get<ActivityItem[]>(key)) ?? [];
  await ext.set(key, [item, ...list].slice(0, ACTIVITY_LIMIT));
}

async function estimate(params: SendParams) {
  if (core.estimate) return core.estimate(params);
  const gasPrice = await chain.getGasPrice();
  const maxFeePerGasWei = (gasPrice * 12n) / 10n;
  return { gasLimit: GAS_LIMIT_FALLBACK, maxFeePerGasWei, feeWei: GAS_LIMIT_FALLBACK * maxFeePerGasWei };
}

async function afterVaultReady(meta: Meta, patch: Partial<Meta>) {
  const accounts = await core.listAccounts();
  await putMeta({ ...meta, ...patch, vaultCreated: true, activeAccountId: accounts[0]?.id ?? null });
  touch();
}

// ---- handlers ----------------------------------------------------------------
type Handlers = { [K in Request["type"]]: (req: Extract<Request, { type: K }>) => Promise<ResponseMap[K]> };

const handlers: Handlers = {
  getState: () => stateView(),

  async createVault({ passphrase }) {
    const meta = await getMeta();
    if (meta.vaultCreated) throw new UserError("VAULT_EXISTS", "A wallet already exists in this browser");
    if (!isAcceptablePassphrase(passphrase)) throw new UserError("WEAK_PASSPHRASE", "Choose a stronger passphrase");
    await exclusive(() => core.createVault(passphrase));
    await afterVaultReady(EMPTY_META, { backupDone: false, backupAt: null });
    return stateView();
  },

  async unlock({ passphrase }) {
    const meta = await getMeta();
    if (!meta.vaultCreated) throw new UserError("NO_VAULT", "Create or restore a wallet first");
    const guard = (await ext.get<Guard>("unlockGuard")) ?? { fails: 0, retryAt: 0 };
    if (Date.now() < guard.retryAt) throw new UserError("RATE_LIMITED", `Too many attempts. Try again in ${Math.ceil((guard.retryAt - Date.now()) / 1000)}s`);
    try {
      await core.unlock(passphrase);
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
    requireUnlocked();
    const [meta, accounts, active] = await Promise.all([getMeta(), core.listAccounts(), activeAccountId()]);
    return Promise.all(accounts.map(async (a) => ({ id: a.id, label: meta.labels[a.id] ?? a.label, address: await core.getAddress(a.id), active: a.id === active })));
  },

  async createAccount({ label }) {
    requireUnlocked();
    if ((await core.listAccounts()).length >= MAX_ACCOUNTS) throw new UserError("TOO_MANY_ACCOUNTS", `You can have up to ${MAX_ACCOUNTS} accounts`);
    const a = await exclusive(() => core.createAccount(label.trim()));
    const meta = await getMeta();
    await putMeta({ ...meta, activeAccountId: a.id, backupStale: true });
    return { id: a.id, label: a.label, address: await core.getAddress(a.id), active: true };
  },

  async renameAccount({ id, label }) {
    requireUnlocked();
    if (!(await core.listAccounts()).some((a) => a.id === id)) throw new UserError("UNKNOWN_ACCOUNT", "Account not found");
    const meta = await getMeta();
    await putMeta({ ...meta, labels: { ...meta.labels, [id]: label.trim() } });
    return null;
  },

  async switchAccount({ id }) {
    requireUnlocked();
    if (!(await core.listAccounts()).some((a) => a.id === id)) throw new UserError("UNKNOWN_ACCOUNT", "Account not found");
    reviews.clear();
    await putMeta({ ...(await getMeta()), activeAccountId: id });
    return null;
  },

  async getAccountView() {
    const id = await activeAccountId();
    const accounts = await core.listAccounts();
    const [address, leaf] = await Promise.all([core.getAddress(id), core.getLeafStatus(id)]);
    const balanceWei = await chain.getBalance(address).then((b) => b.toString(), () => null);
    return { id, label: await labelFor(id, accounts.find((a) => a.id === id)?.label ?? "Account"), address, balanceWei, leaf };
  },

  async reviewSend({ to, amount }) {
    const id = await activeAccountId();
    const check = validateAddress(to);
    if (!check.ok) throw new UserError("BAD_ADDRESS", check.error);
    const valueWei = parseAmount(amount);
    if (valueWei === null || valueWei <= 0n) throw new UserError("BAD_AMOUNT", "Enter an amount greater than zero");
    const [from, leaf, accounts, meta] = await Promise.all([core.getAddress(id), core.getLeafStatus(id), core.listAccounts(), getMeta()]);
    if (leaf.used >= leaf.total) throw new UserError("KEYS_EXHAUSTED", "This account has used all of its one-time keys. Rotate the key first.");
    const params: SendParams = { accountId: id, to: check.address, valueWei, data: "0x" };
    const [balance, fee, contract] = await Promise.all([
      chain.getBalance(from).catch(() => null),
      estimate(params).catch(() => { throw new UserError("NETWORK", "Couldn't reach the network to estimate the fee"); }),
      chain.isContract(check.address).catch(() => false),
    ]);
    const lower = check.address.toLowerCase();
    const own = await Promise.all(accounts.map((a) => core.getAddress(a.id).then((x) => x.toLowerCase())));
    const self = lower === from.toLowerCase();
    const total = valueWei + fee.feeWei;
    const insufficient = balance !== null && total > balance;
    const reviewId = randomHex(16);
    const expiresAt = Date.now() + REVIEW_TTL_MS;
    reviews.set(reviewId, { params, expiresAt, insufficient });
    return {
      reviewId, from, fromLabel: await labelFor(id, accounts.find((a) => a.id === id)?.label ?? "Account"), to: check.address,
      valueWei: valueWei.toString(), feeWei: fee.feeWei.toString(), gasLimit: fee.gasLimit.toString(), maxFeePerGasWei: fee.maxFeePerGasWei.toString(),
      totalWei: total.toString(), balanceWei: balance?.toString() ?? null, insufficient, nextLeaf: leaf.used, expiresAt,
      warnings: { newRecipient: !self && !meta.knownRecipients.includes(lower) && !own.includes(lower), contract, self },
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
    if (review.insufficient) throw new UserError("INSUFFICIENT_FUNDS", "Not enough QMS to cover the amount and the network fee");
    const res = await exclusive(() => core.buildAndSend(review.params));
    const to = review.params.to.toLowerCase();
    const fresh = await getMeta();
    if (!fresh.knownRecipients.includes(to)) await putMeta({ ...fresh, knownRecipients: [...fresh.knownRecipients, to].slice(-500) });
    await recordActivity(id, { kind: "send", txHash: res.txHash, userOpHash: res.userOpHash, to: review.params.to, valueWei: review.params.valueWei.toString(), leaf: res.leaf, at: Date.now() });
    return { txHash: res.txHash, userOpHash: res.userOpHash, leaf: res.leaf };
  },

  async getActivity() {
    const id = await activeAccountId();
    return (await ext.get<ActivityItem[]>(`activity:${id}`)) ?? [];
  },

  async exportBackup({ passphrase }) {
    requireUnlocked();
    if (!isAcceptablePassphrase(passphrase)) throw new UserError("WEAK_PASSPHRASE", "Choose a stronger backup passphrase");
    const blob = await exclusive(() => core.exportBackup(passphrase));
    const stamp = new Date().toISOString().slice(0, 10);
    return { blob, filename: `qms-wallet-backup-${stamp}.json` };
  },

  async confirmBackup() {
    requireUnlocked();
    await putMeta({ ...(await getMeta()), backupDone: true, backupStale: false, backupAt: Date.now() });
    return stateView();
  },

  async importBackup({ blob, passphrase, replace }) {
    const meta = await getMeta();
    if (meta.vaultCreated) {
      if (!replace) throw new UserError("VAULT_EXISTS", "A wallet already exists in this browser");
      if (core.isLocked() || !meta.backupDone) throw new UserError("REPLACE_BLOCKED", "Unlock the current wallet and back it up before replacing it");
    }
    try {
      await exclusive(async () => {
        await lockNow();
        await core.importBackup(blob, passphrase);
      });
    } catch (e) {
      if (e instanceof CoreError && (e.code === "BAD_BACKUP" || e.code === "BAD_PASSPHRASE")) throw new UserError("BAD_BACKUP", "Wrong passphrase, or this isn't a valid wallet backup");
      throw e;
    }
    reviews.clear();
    await afterVaultReady(EMPTY_META, { backupDone: true, backupAt: Date.now() });
    return stateView();
  },

  async planRotation() {
    const id = await activeAccountId();
    const p = await core.planRotation(id);
    return { used: p.used, total: p.total, remaining: p.remaining, recommended: p.recommended, summary: p.summary };
  },

  async executeRotation() {
    const id = await activeAccountId();
    if (!(await getMeta()).backupDone) throw new UserError("BACKUP_REQUIRED", "Back up your wallet before rotating keys");
    const r = await exclusive(() => core.executeRotation(id));
    await putMeta({ ...(await getMeta()), backupStale: true });
    await recordActivity(id, { kind: "rotation", txHash: r.txHash, userOpHash: null, to: null, valueWei: "0", leaf: null, at: Date.now() });
    return { txHash: r.txHash };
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
    scheduleLock();
    return { ...settings };
  },
};

const PASSIVE = new Set<Request["type"]>(["getState", "getAccountView", "getActivity", "listAccounts", "getSettings"]);

async function handle(req: Request): Promise<unknown> {
  await ready;
  await enforceIdle();
  const result = await (handlers[req.type] as (r: Request) => Promise<unknown>)(req);
  if (!PASSIVE.has(req.type) && req.type !== "lock" && !core.isLocked()) touch();
  return result;
}

const USER_MESSAGES: Partial<Record<CoreError["code"], string>> = {
  LOCKED: "Your wallet is locked",
  NO_VAULT: "Create or restore a wallet first",
  VAULT_EXISTS: "A wallet already exists in this browser",
  KEYS_EXHAUSTED: "This account has used all of its one-time keys. Rotate the key first.",
  UNKNOWN_ACCOUNT: "Account not found",
  TOO_MANY_ACCOUNTS: `You can have up to ${MAX_ACCOUNTS} accounts`,
  SEND_FAILED: "The bundler rejected the transaction",
};

function toError(e: unknown): Response {
  if (e instanceof UserError) return { ok: false, code: e.code, error: e.message };
  if (e instanceof CoreError) return { ok: false, code: e.code, error: USER_MESSAGES[e.code] ?? "The wallet couldn't complete that" };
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
