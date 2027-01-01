import type { ChainReader, CoreNetwork, Hex } from "./types";
import { cleanTokenText } from "../shared/tokens";
import {
  buildSwapPath,
  decodeAddressWord,
  decodeGetAmountsOut,
  encodeAllowance,
  encodeGetAmountsOut,
  encodeGetPair,
  QWAP_FACTORY_ADDRESS,
  QWAP_ROUTER_ADDRESS,
  WQMS_ADDRESS,
} from "../shared/swap";

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const secs = Number(header.trim());
  if (Number.isFinite(secs) && secs >= 0 && secs <= 10) return Math.round(secs * 1000);
  return null;
}

class RpcHttpError extends Error {
  constructor(readonly status: number, readonly retryAfterMs: number | null = null) {
    super(`RPC HTTP ${status}`);
  }
}

/**
 * Runs an async operation with exponential backoff on transient failures.
 * Exposed for deterministic unit tests via injectable sleep.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  const baseDelayMs = Math.max(0, opts.baseDelayMs ?? 300);
  const sleep = opts.sleep ?? defaultSleep;
  let lastErr: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (err instanceof RpcHttpError && !isRetryableStatus(err.status)) throw err;
      if (attempt + 1 >= attempts) break;
      const retryAfter = err instanceof RpcHttpError && err.retryAfterMs !== null ? err.retryAfterMs : null;
      const delay = retryAfter ?? baseDelayMs * (attempt + 1) * (attempt + 1);
      if (delay > 0) await sleep(delay);
    }
  }
  throw lastErr;
}

function rpcUrlsOf(primary: string, fallbacks?: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const u of [primary, ...(fallbacks ?? [])]) {
    const trimmed = u.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

async function rpcOnce<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new RpcHttpError(res.status, parseRetryAfterMs(res.headers?.get?.("retry-after") ?? null));
  const body = (await res.json()) as { result?: T; error?: unknown };
  if (body.error !== undefined || body.result === undefined) throw new Error("RPC error");
  return body.result;
}

export async function rpcWithRetry<T>(
  urls: readonly string[],
  method: string,
  params: unknown[],
  opts?: RetryOptions,
): Promise<T> {
  const list = urls.length ? urls : [""];
  return withRetry(async (attempt) => {
    const url = list[attempt % list.length]!;
    return rpcOnce<T>(url, method, params);
  }, opts);
}

async function rpc<T>(url: string, method: string, params: unknown[], fallbacks?: readonly string[]): Promise<T> {
  return rpcWithRetry<T>(rpcUrlsOf(url, fallbacks), method, params);
}

const hexQuantity = (v: unknown): bigint => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new Error("bad quantity");
  return BigInt(v);
};

export class RpcChain implements ChainReader {
  constructor(private readonly network: () => CoreNetwork, private readonly retryOpts?: RetryOptions) {}
  private urls(): string[] {
    const n = this.network();
    return rpcUrlsOf(n.rpcUrl, n.rpcFallbackUrls);
  }
  async getBalance(address: Hex) {
    return hexQuantity(await rpcWithRetry(this.urls(), "eth_getBalance", [address, "latest"], this.retryOpts));
  }
  async getGasPrice() {
    return hexQuantity(await rpcWithRetry(this.urls(), "eth_gasPrice", [], this.retryOpts));
  }
  async isContract(address: Hex) {
    const code = await rpcWithRetry<string>(this.urls(), "eth_getCode", [address, "latest"], this.retryOpts);
    return typeof code === "string" && code !== "0x" && code !== "0x0";
  }
  async getChainId() {
    return Number(hexQuantity(await rpcWithRetry(this.urls(), "eth_chainId", [], this.retryOpts)));
  }
}

function decodeAbiString(hex: unknown): string {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]+$/.test(hex) || hex.length < 4) return "";
  const raw = hex.slice(2);
  const bytes = new Uint8Array(raw.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(raw.slice(i * 2, i * 2 + 2), 16);
  const dec = new TextDecoder("utf-8", { fatal: false });
  if (bytes.length >= 64) {
    const off = Number(BigInt("0x" + raw.slice(0, 64)));
    if (off >= 0 && off + 32 <= bytes.length) {
      const len = Number(BigInt("0x" + raw.slice(off * 2, off * 2 + 64)));
      if (len >= 0 && off + 32 + len <= bytes.length) return dec.decode(bytes.subarray(off + 32, off + 32 + len)).replace(/[\u0000-\u001f\u007f]/g, "").trim();
    }
  }
  return dec.decode(bytes).replace(/\0+$/g, "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

async function rpcBatchOnce(url: string, calls: { method: string; params: unknown[] }[]): Promise<(unknown | null)[]> {
  if (!calls.length) return [];
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(calls.map((c, i) => ({ jsonrpc: "2.0", id: i + 1, ...c }))),
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new RpcHttpError(res.status, parseRetryAfterMs(res.headers?.get?.("retry-after") ?? null));
  const body = (await res.json()) as { id?: number; result?: unknown; error?: unknown }[];
  if (!Array.isArray(body)) throw new Error("RPC batch error");
  const byId = new Map(body.map((r) => [r?.id, r?.error === undefined ? r?.result : null]));
  return calls.map((_, i) => byId.get(i + 1) ?? null);
}

export async function rpcBatchWithRetry(
  urls: readonly string[],
  calls: { method: string; params: unknown[] }[],
  opts?: RetryOptions,
): Promise<(unknown | null)[]> {
  if (!calls.length) return [];
  const list = urls.length ? urls : [""];
  return withRetry(async (attempt) => {
    const url = list[attempt % list.length]!;
    return rpcBatchOnce(url, calls);
  }, opts);
}

/** Single batched eth_call (balanceOf) for all tracked ERC-20 tokens; returns lowercase address -> raw integer string or null. */
export async function fetchTokenBalances(
  rpcUrl: string,
  account: string,
  tokens: readonly string[],
  fallbackUrls?: readonly string[],
  retryOpts?: RetryOptions,
): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  if (!tokens.length) return out;
  const data = "0x70a08231" + "0".repeat(24) + account.slice(2).toLowerCase();
  const calls = tokens.map((t) => ({ method: "eth_call", params: [{ to: t, data }, "latest"] }));
  let res: (unknown | null)[] = [];
  try {
    res = await rpcBatchWithRetry(rpcUrlsOf(rpcUrl, fallbackUrls), calls, retryOpts);
  } catch {
    res = [];
  }
  tokens.forEach((t, i) => {
    const r = res[i];
    out[t.toLowerCase()] = typeof r === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(r) ? BigInt(r).toString() : null;
  });
  return out;
}

/** Reads an ERC-20 contract's symbol, decimals and name from chain in one batch. */
export async function fetchTokenMeta(rpcUrl: string, address: string, fallbackUrls?: readonly string[]): Promise<{ symbol: string; name: string; decimals: number }> {
  const [code, symHex, decHex, nameHex] = await rpcBatchWithRetry(rpcUrlsOf(rpcUrl, fallbackUrls), [
    { method: "eth_getCode", params: [address, "latest"] },
    { method: "eth_call", params: [{ to: address, data: "0x95d89b41" }, "latest"] },
    { method: "eth_call", params: [{ to: address, data: "0x313ce567" }, "latest"] },
    { method: "eth_call", params: [{ to: address, data: "0x06fdde03" }, "latest"] },
  ]);
  if (typeof code !== "string" || code === "0x" || code === "0x0") throw new Error("No contract found at this address on QMS Testnet 2");
  const symbol = cleanTokenText(decodeAbiString(symHex)).slice(0, 16).trim();
  if (!symbol) throw new Error("Contract didn't return an ERC-20 symbol()");
  if (typeof decHex !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(decHex)) throw new Error("Contract didn't return ERC-20 decimals()");
  const decimals = Number(BigInt(decHex));
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error("Unsupported token decimals");
  const name = cleanTokenText(decodeAbiString(nameHex)).slice(0, 40).trim() || symbol;
  return { symbol, name, decimals };
}

export async function fetchChainId(rpcUrl: string): Promise<number> {
  return Number(hexQuantity(await rpc(rpcUrl, "eth_chainId", [])));
}

/** R5: a bundler is accepted only when it reports chain 19480 and serves the EntryPoint v0.7 this wallet uses. */
export async function checkBundler(url: string, chainId: number, entryPoint: string): Promise<"ok" | "wrong-chain" | "no-entrypoint"> {
  if (Number(hexQuantity(await rpc(url, "eth_chainId", []))) !== chainId) return "wrong-chain";
  const eps = await rpc<unknown>(url, "eth_supportedEntryPoints", []);
  return Array.isArray(eps) && eps.some((e) => typeof e === "string" && e.toLowerCase() === entryPoint.toLowerCase()) ? "ok" : "no-entrypoint";
}

export interface BatchedBalances {
  balanceWei: string | null;
  tokens: Record<string, string | null>;
}

const MAX_BALANCE_BATCH = 15;

/**
 * Fetches native QMS balance and all ERC-20 token balances in a single JSON-RPC batch
 * (chunked if there are many custom tokens) with retry, backoff, and fallback RPC support.
 */
export async function fetchAccountBalances(
  rpcUrl: string,
  account: string,
  tokens: readonly string[],
  fallbackUrls?: readonly string[],
  retryOpts?: RetryOptions,
): Promise<BatchedBalances> {
  const data = "0x70a08231" + "0".repeat(24) + account.slice(2).toLowerCase();
  const calls: { method: string; params: unknown[] }[] = [
    { method: "eth_getBalance", params: [account, "latest"] },
    ...tokens.map((t) => ({ method: "eth_call", params: [{ to: t, data }, "latest"] })),
  ];
  const urls = rpcUrlsOf(rpcUrl, fallbackUrls);
  const results: (unknown | null)[] = [];
  for (let i = 0; i < calls.length; i += MAX_BALANCE_BATCH) {
    const chunk = calls.slice(i, i + MAX_BALANCE_BATCH);
    try {
      const part = await rpcBatchWithRetry(urls, chunk, retryOpts);
      results.push(...part);
    } catch {
      results.push(...chunk.map(() => null));
    }
  }
  const nativeRaw = results[0];
  const balanceWei = typeof nativeRaw === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(nativeRaw)
    ? BigInt(nativeRaw).toString()
    : null;
  const tokenMap: Record<string, string | null> = {};
  tokens.forEach((t, idx) => {
    const r = results[idx + 1];
    tokenMap[t.toLowerCase()] = typeof r === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(r)
      ? BigInt(r).toString()
      : null;
  });
  return { balanceWei, tokens: tokenMap };
}

export interface OnChainSwapQuote {
  path: string[];
  routeKind: "direct" | "via-wqms";
  amountOut: bigint | null;
  allowance: bigint | null;
  balanceIn: bigint | null;
}

/**
 * Reads pair existence (for non-WQMS pairs), tokenIn allowance for QWAP router, tokenIn balance,
 * and router.getAmountsOut in minimal batched RPC calls.
 */
export async function fetchSwapQuote(
  rpcUrl: string,
  account: string,
  tokenIn: string,
  tokenOut: string,
  amountIn: bigint,
  fallbackUrls?: readonly string[],
  retryOpts?: RetryOptions,
): Promise<OnChainSwapQuote> {
  const urls = rpcUrlsOf(rpcUrl, fallbackUrls);
  const wqmsLow = WQMS_ADDRESS.toLowerCase();
  const eitherWqms = tokenIn.toLowerCase() === wqmsLow || tokenOut.toLowerCase() === wqmsLow;
  const balData = "0x70a08231" + "0".repeat(24) + account.slice(2).toLowerCase();
  const allowData = encodeAllowance(account, QWAP_ROUTER_ADDRESS);

  const prepCalls: { method: string; params: unknown[] }[] = [
    { method: "eth_call", params: [{ to: tokenIn, data: balData }, "latest"] },
    { method: "eth_call", params: [{ to: tokenIn, data: allowData }, "latest"] },
  ];
  if (!eitherWqms) {
    prepCalls.push({ method: "eth_call", params: [{ to: QWAP_FACTORY_ADDRESS, data: encodeGetPair(tokenIn, tokenOut) }, "latest"] });
  }
  const prep = await rpcBatchWithRetry(urls, prepCalls, retryOpts);
  const parseWord = (v: unknown): bigint | null =>
    typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : null;
  const balanceIn = parseWord(prep[0]);
  const allowance = parseWord(prep[1]);
  const directPair = eitherWqms ? true : decodeAddressWord(prep[2]) !== null;

  const candidates: string[][] = eitherWqms
    ? [buildSwapPath(tokenIn, tokenOut, true)]
    : directPair
      ? [buildSwapPath(tokenIn, tokenOut, true), buildSwapPath(tokenIn, tokenOut, false)]
      : [buildSwapPath(tokenIn, tokenOut, false)];

  const quoteRes = await rpcBatchWithRetry(
    urls,
    candidates.map((p) => ({
      method: "eth_call",
      params: [{ to: QWAP_ROUTER_ADDRESS, data: encodeGetAmountsOut(amountIn, p) }, "latest"],
    })),
    retryOpts,
  );

  let path = candidates[0]!;
  let amountOut: bigint | null = null;
  candidates.forEach((p, idx) => {
    const amounts = decodeGetAmountsOut(quoteRes[idx]);
    if (!amounts || amounts.length !== p.length) return;
    const out = amounts[amounts.length - 1]!;
    if (out > 0n && (amountOut === null || out > amountOut)) {
      path = p;
      amountOut = out;
    }
  });

  return {
    path,
    routeKind: path.length === 2 ? "direct" : "via-wqms",
    amountOut,
    allowance,
    balanceIn,
  };
}
