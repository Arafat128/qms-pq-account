// The single place the extension builds its wallet core: packages/wallet-core over chrome.storage and the RPC/bundler from settings.
import {
  CoreError, RpcBundlerClient, RpcChainReader, WalletCore,
  type BundlerClient, type ChainReader as CoreChainReader, type StorageAdapter as CoreStorageAdapter,
} from "@qms-pq/wallet-core";
import { RpcChain } from "./chain";
import type { ChainReader, CoreDeps, StorageAdapter } from "./types";

export type CoreKind = "real";
export const CORE_KIND: CoreKind = "real";
export const RPC_TIMEOUT_MS = 30_000;
const SCAN_DEADLINE_MS = 120_000;
const RATE_LIMITED = /rate limit|too many requests|HTTP 429/i;

/** The core stores strings; anything else under its keys reads as missing (the core then fails closed). */
export function coreStorage(s: StorageAdapter): CoreStorageAdapter {
  return {
    async get(key) { const v = await s.get<unknown>(key); return typeof v === "string" ? v : null; },
    set: (key, value) => s.set(key, value),
    remove: (key) => s.remove(key),
  };
}

type FetchInit = { method: string; headers: Record<string, string>; body: string };
const rpcFetch = (url: string, init: FetchInit) =>
  fetch(url, { ...init, credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(RPC_TIMEOUT_MS) });

/** Follows the RPC URL from settings: a new client is built only when the URL changes. */
function current<T>(url: () => string, make: (u: string) => T): () => T {
  let last = "", inst: T | null = null;
  return () => { const u = url(); if (!inst || u !== last) { inst = make(u); last = u; } return inst; };
}

class SettingsChainReader implements CoreChainReader {
  constructor(private readonly c: () => CoreChainReader) {}
  chainId() { return this.c().chainId(); }
  accountState(...a: Parameters<CoreChainReader["accountState"]>) { return this.c().accountState(...a); }
  /**
   * Leaf scans ask the EntryPoint for up to 1,024 nonces, which public RPCs rate-limit. An undeployed account has never
   * run a UserOp, so all its nonces are zero and no scan is needed. Otherwise scan in slices with backoff on rate
   * limits, and fail with a clear error at the deadline instead of hanging.
   */
  async leafUsage(...[account, epoch, leaves]: Parameters<CoreChainReader["leafUsage"]>) {
    const c = this.c();
    if (!(await c.accountState(account)).deployed) return leaves.map(() => false);
    const deadline = Date.now() + SCAN_DEADLINE_MS;
    const out: boolean[] = [];
    for (let i = 0; i < leaves.length; i += 128) {
      const slice = leaves.slice(i, i + 128);
      for (let delay = 500; ; delay = Math.min(delay * 2, 8000)) {
        try { out.push(...await c.leafUsage(account, epoch, slice)); break; } catch (e) {
          if (!RATE_LIMITED.test(String((e as Error)?.message))) throw e;
          if (Date.now() + delay > deadline) throw new CoreError("CHAIN", "the RPC endpoint is rate limiting the key-usage check; try again in a minute or set your own RPC in Settings");
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }
    return out;
  }
  entryPointUserOpHash(...a: Parameters<CoreChainReader["entryPointUserOpHash"]>) { return this.c().entryPointUserOpHash(...a); }
  factoryAddress(...a: Parameters<CoreChainReader["factoryAddress"]>) { return this.c().factoryAddress(...a); }
  latestTimestamp() { return this.c().latestTimestamp(); }
  spendRoom(...a: Parameters<CoreChainReader["spendRoom"]>) { return this.c().spendRoom(...a); }
  spendInfo(...a: Parameters<CoreChainReader["spendInfo"]>) { return this.c().spendInfo(...a); }
}

class SettingsBundler implements BundlerClient {
  constructor(private readonly b: () => BundlerClient) {}
  supportedEntryPoints() { return this.b().supportedEntryPoints(); }
  gasPrice() { return this.b().gasPrice(); }
  estimate(...a: Parameters<BundlerClient["estimate"]>) { return this.b().estimate(...a); }
  send(...a: Parameters<BundlerClient["send"]>) { return this.b().send(...a); }
  receipt(...a: Parameters<BundlerClient["receipt"]>) { return this.b().receipt(...a); }
}

export function createWalletCore(deps: CoreDeps): WalletCore {
  const chain = current(() => deps.network().rpcUrl, (u) => new RpcChainReader(u, rpcFetch));
  const bundler = current(() => deps.network().bundlerUrl, (u) => new RpcBundlerClient(u, rpcFetch));
  return new WalletCore({
    storage: coreStorage(deps.storage),
    chain: new SettingsChainReader(chain),
    bundler: new SettingsBundler(bundler),
    chainId: deps.network().chainId,
    ...(deps.onKdfProgress ? { onKdfProgress: deps.onKdfProgress } : {}),
  });
}

export function createChainReader(deps: CoreDeps): ChainReader {
  return new RpcChain(deps.network);
}

export { CoreError, WalletCore } from "@qms-pq/wallet-core";
export type { AccountInfo, AccountStatus, GasQuote, LeafStatus, SendResult, RotationResult, CoreErrorCode } from "@qms-pq/wallet-core";
export * from "./types";
