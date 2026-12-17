import { CHAIN_ID, CHAIN_ID_HEX } from "./constants";

/** Runtime port name the content-script bridge uses to reach the background. */
export const DAPP_PORT = "qms-dapp";
/** How long a site stays connected before it has to ask again. */
export const SITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** An approval window that gets no answer in this time is rejected. */
export const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
export const MAX_PENDING_APPROVALS = 8;
/** At most this many of the 8 for websites, or for WalletConnect, so one kind can't lock out the other. */
export const MAX_PENDING_PER_SOURCE = 6;
/** At most this many waiting per website, WalletConnect session or app (more get -32002, request already pending). */
export const MAX_PENDING_PER_SITE = 2;
/** WalletConnect connection requests waiting at once (an app can re-send proposals on its pairing at any time). */
export const MAX_PENDING_WC_PROPOSALS = 2;
export const MAX_SITES = 100;
export const MAX_CALLDATA_BYTES = 64 * 1024;
export const MAX_PARAMS_CHARS = 256 * 1024;

export const RPC_ERR = {
  USER_REJECTED: 4001, UNAUTHORIZED: 4100, UNSUPPORTED: 4200, DISCONNECTED: 4900, UNKNOWN_CHAIN: 4902,
  INVALID_REQUEST: -32600, INVALID_PARAMS: -32602, INTERNAL: -32603, PENDING: -32002, LIMIT: -32005,
} as const;

export class ProviderError extends Error {
  constructor(public readonly code: number, message: string, public readonly data?: unknown) { super(message); }
}
export interface ProviderErrorView { code: number; message: string; data?: unknown }
export function toProviderError(e: unknown): ProviderErrorView {
  if (e instanceof ProviderError) return { code: e.code, message: e.message, ...(e.data === undefined ? {} : { data: e.data }) };
  return { code: RPC_ERR.INTERNAL, message: "The wallet couldn't complete this request." };
}
export const rejected = (message = "You rejected the request.") => new ProviderError(RPC_ERR.USER_REJECTED, message);

/** Read-only methods passed to the QMS RPC unchanged. Nothing here can sign or move funds. */
export const READ_METHODS: ReadonlyMap<string, number> = new Map([
  ["eth_blockNumber", 0], ["eth_gasPrice", 0], ["eth_maxPriorityFeePerGas", 0], ["eth_feeHistory", 3],
  ["eth_getBalance", 2], ["eth_call", 3], ["eth_estimateGas", 3], ["eth_getCode", 2], ["eth_getTransactionCount", 2],
  ["eth_getTransactionReceipt", 1], ["eth_getTransactionByHash", 1], ["eth_getBlockByNumber", 2], ["eth_getBlockByHash", 2],
  ["eth_getLogs", 1], ["eth_getStorageAt", 3],
]);
export const SIGN_METHODS: ReadonlySet<string> = new Set(["personal_sign", "eth_sign", "eth_signTypedData", "eth_signTypedData_v1", "eth_signTypedData_v3", "eth_signTypedData_v4", "eth_signTransaction"]);
export const SIGNING_DISABLED = "Message signing is turned off in PQ Wallet. Every signature uses up one of your one-time post-quantum (LMS) keys, so the wallet only signs transactions you review and approve.";
export const ONLY_QMS = "PQ Wallet only works on QMS Testnet 2 (chain ID 19480).";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/** A web origin the wallet accepts: https, or http on localhost / 127.0.0.1. Returns the normalised origin or null. */
export function normalizeOrigin(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 200) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.origin === "null" || u.username || u.password) return null;
  if (u.protocol === "https:") return u.origin;
  if (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname)) return u.origin;
  return null;
}

export interface PortSender { id?: string; origin?: string; url?: string; tab?: unknown; frameId?: number }
/** The requesting site, read only from the browser's own sender record (never from anything the page sends). Top frames of tabs only. */
export function senderOrigin(sender: PortSender | undefined, extensionId: string): string | null {
  if (!sender || sender.id !== extensionId || !sender.tab || sender.frameId !== 0) return null;
  const fromUrl = typeof sender.url === "string" ? normalizeOrigin(sender.url) : null;
  const fromOrigin = sender.origin === undefined ? fromUrl : normalizeOrigin(sender.origin);
  if (!fromOrigin || (fromUrl && fromUrl !== fromOrigin)) return null;
  return fromOrigin;
}

export interface SiteGrant { origin: string; connectedAt: number; expiresAt: number }
export function liveSites(raw: unknown, now: number): SiteGrant[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((s): s is SiteGrant =>
    !!s && typeof s === "object" && normalizeOrigin((s as SiteGrant).origin) === (s as SiteGrant).origin &&
    Number.isFinite((s as SiteGrant).connectedAt) && Number.isFinite((s as SiteGrant).expiresAt) && (s as SiteGrant).expiresAt > now);
}
export function grantSite(sites: SiteGrant[], origin: string, now: number): SiteGrant[] {
  const rest = sites.filter((s) => s.origin !== origin);
  return [...rest, { origin, connectedAt: now, expiresAt: now + SITE_TTL_MS }].slice(-MAX_SITES);
}

export type Hex = `0x${string}`;
export interface DappTx { from: Hex | null; to: Hex; valueWei: bigint; data: Hex }
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const QUANTITY = /^0x[0-9a-fA-F]{1,64}$/;
const BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
export const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const invalid = (m: string) => new ProviderError(RPC_ERR.INVALID_PARAMS, m);

export function chainIdOf(v: unknown): number | null {
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  if (typeof v === "string" && /^0x[0-9a-fA-F]{1,16}$/.test(v)) return Number.parseInt(v.slice(2), 16);
  if (typeof v === "string" && /^[0-9]{1,16}$/.test(v)) return Number(v);
  return null;
}

/**
 * Checks a dApp's eth_sendTransaction call. active: the connected account (null: not known yet, so from is checked
 * later). Gas, fee and nonce fields are ignored: the wallet sets them itself and shows them on the review screen.
 */
export function parseDappTx(params: unknown, active: string | null): DappTx {
  if (!Array.isArray(params) || params.length !== 1 || !isPlain(params[0])) throw invalid("eth_sendTransaction takes one transaction object");
  const t = params[0];
  if (t.from !== undefined) {
    if (typeof t.from !== "string" || !ADDRESS.test(t.from)) throw invalid("from is not a valid address");
    if (active !== null && t.from.toLowerCase() !== active.toLowerCase()) throw new ProviderError(RPC_ERR.UNAUTHORIZED, "from is not the connected account");
  }
  if (t.chainId !== undefined && chainIdOf(t.chainId) !== CHAIN_ID) throw new ProviderError(RPC_ERR.UNKNOWN_CHAIN, ONLY_QMS);
  if (t.to === undefined || t.to === null) throw invalid("Contract deployment from a website is not supported");
  if (typeof t.to !== "string" || !ADDRESS.test(t.to)) throw invalid("to is not a valid address");
  let valueWei = 0n;
  if (t.value !== undefined && t.value !== null) {
    if (typeof t.value !== "string" || !QUANTITY.test(t.value)) throw invalid("value must be a hex quantity");
    valueWei = BigInt(t.value);
  }
  const rawData = t.data ?? t.input;
  if (t.data !== undefined && t.input !== undefined && t.data !== t.input) throw invalid("data and input differ");
  let data: Hex = "0x";
  if (rawData !== undefined && rawData !== null) {
    if (typeof rawData !== "string" || !BYTES.test(rawData)) throw invalid("data must be hex bytes");
    if ((rawData.length - 2) / 2 > MAX_CALLDATA_BYTES) throw invalid("data is too large");
    data = rawData.toLowerCase() as Hex;
  }
  if (valueWei === 0n && data === "0x") throw invalid("This transaction sends nothing");
  return { from: typeof t.from === "string" ? (t.from as Hex) : null, to: t.to as Hex, valueWei, data };
}

export interface DappContext {
  /** Whether the site is connected now. null: unknown because the wallet is locked. */
  connected(origin: string): Promise<boolean | null>;
  accounts(origin: string): Promise<string[]>;
  requestAccounts(origin: string): Promise<string[]>;
  sendTransaction(origin: string, tx: DappTx): Promise<string>;
  disconnect(origin: string): Promise<void>;
  rpc(method: string, params: unknown[]): Promise<unknown>;
}

const permission = (origin: string) => ({ parentCapability: "eth_accounts", invoker: origin, caveats: [] as unknown[] });

/** Routes one EIP-1193 request from a site. origin comes from the browser, never from the page. */
export async function routeDappRequest(ctx: DappContext, origin: string, method: unknown, params: unknown): Promise<unknown> {
  if (typeof method !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(method)) throw new ProviderError(RPC_ERR.INVALID_REQUEST, "Invalid method");
  if (params !== undefined && params !== null && !Array.isArray(params) && !isPlain(params)) throw invalid("params must be an array or an object");
  let size = 0;
  try { size = JSON.stringify(params ?? null).length; } catch { throw invalid("params must be JSON"); }
  if (size > MAX_PARAMS_CHARS) throw invalid("params are too large");
  const list: unknown[] = Array.isArray(params) ? params : params === undefined || params === null ? [] : [params];
  switch (method) {
    case "eth_chainId": return CHAIN_ID_HEX;
    case "net_version": return String(CHAIN_ID);
    case "web3_clientVersion": return "QMSWallet/0.1.0";
    case "eth_accounts": return ctx.accounts(origin);
    case "eth_coinbase": return (await ctx.accounts(origin))[0] ?? null;
    case "eth_requestAccounts": return ctx.requestAccounts(origin);
    case "wallet_requestPermissions": {
      const p = list[0];
      if (!isPlain(p) || Object.keys(p).length !== 1 || !Object.hasOwn(p, "eth_accounts")) throw invalid("Only the eth_accounts permission is available");
      await ctx.requestAccounts(origin);
      return [permission(origin)];
    }
    case "wallet_getPermissions": return (await ctx.connected(origin)) ? [permission(origin)] : [];
    case "wallet_revokePermissions": await ctx.disconnect(origin); return null;
    case "wallet_switchEthereumChain":
    case "wallet_addEthereumChain": {
      const p = list[0];
      if (!isPlain(p)) throw invalid("Missing chainId");
      if (chainIdOf(p.chainId) === CHAIN_ID) return null;
      throw new ProviderError(method === "wallet_switchEthereumChain" ? RPC_ERR.UNKNOWN_CHAIN : RPC_ERR.UNSUPPORTED, ONLY_QMS);
    }
    case "eth_sendTransaction": {
      const tx = parseDappTx(list, null);
      if ((await ctx.connected(origin)) === false) throw new ProviderError(RPC_ERR.UNAUTHORIZED, "Connect this site to PQ Wallet first");
      return ctx.sendTransaction(origin, tx);
    }
  }
  if (SIGN_METHODS.has(method)) throw new ProviderError(RPC_ERR.UNSUPPORTED, SIGNING_DISABLED);
  const max = READ_METHODS.get(method);
  if (max === undefined) throw new ProviderError(RPC_ERR.UNSUPPORTED, "PQ Wallet doesn't support " + method);
  if (!Array.isArray(params) && params !== undefined && params !== null) throw invalid(method + " takes an array of params");
  if (list.length > max) throw invalid(method + " takes at most " + max + " params");
  return ctx.rpc(method, list);
}

/** First 4 bytes of calldata (the function selector), or null for a plain transfer. */
export const selectorOf = (data: string): string | null => (data.length >= 10 ? data.slice(0, 10) : null);
