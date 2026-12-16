// The single place the extension builds its wallet core: packages/wallet-core over chrome.storage and the RPC/bundler from settings.
import {
  RpcBundlerClient, RpcChainReader, WalletCore,
  type BundlerClient, type ChainReader as CoreChainReader, type StorageAdapter as CoreStorageAdapter,
} from "@qms-pq/wallet-core";
import { RpcChain } from "./chain";
import type { ChainReader, CoreDeps, StorageAdapter } from "./types";

export type CoreKind = "real";
export const CORE_KIND: CoreKind = "real";
export const RPC_TIMEOUT_MS = 30_000;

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

export class SettingsChainReader implements CoreChainReader {
  constructor(private readonly c: () => CoreChainReader) {}
  chainId() { return this.c().chainId(); }
  accountState(...a: Parameters<CoreChainReader["accountState"]>) { return this.c().accountState(...a); }
  /** An undeployed account has never run a UserOp, so all its nonces are zero: skip the 1,024-nonce scan. Slicing and
   *  rate-limit backoff with a deadline live in the core's RPC client. */
  async leafUsage(...[account, epoch, leaves]: Parameters<CoreChainReader["leafUsage"]>) {
    const c = this.c();
    if (!(await c.accountState(account)).deployed) return leaves.map(() => false);
    return c.leafUsage(account, epoch, leaves);
  }
  entryPointUserOpHash(...a: Parameters<CoreChainReader["entryPointUserOpHash"]>) { return this.c().entryPointUserOpHash(...a); }
  factoryAddress(...a: Parameters<CoreChainReader["factoryAddress"]>) { return this.c().factoryAddress(...a); }
  latestTimestamp() { return this.c().latestTimestamp(); }
  spendRoom(...a: Parameters<CoreChainReader["spendRoom"]>) { return this.c().spendRoom(...a); }
  spendInfo(...a: Parameters<CoreChainReader["spendInfo"]>) { return this.c().spendInfo(...a); }
  /** Native balance and EntryPoint deposit, kept apart (AccountFunds), so the core's prefund check runs before signing. */
  accountFunds(account: Parameters<NonNullable<CoreChainReader["accountFunds"]>>[0]) {
    const c = this.c();
    return c.accountFunds ? c.accountFunds(account) : Promise.reject(new Error("chain reader has no accountFunds"));
  }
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
