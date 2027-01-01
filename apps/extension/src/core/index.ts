// The single place the extension builds its wallet core: packages/wallet-core over chrome.storage and the RPC/bundler from settings.
import {
  FailoverBundler, QMS_TESTNET_CHAIN_ID, RpcBundlerClient, RpcChainReader, WalletCore,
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

/** Follows a settings value: a new client is built only when its key changes. */
function current<T>(key: () => string, make: (k: string) => T): () => T {
  let last = "", inst: T | null = null;
  return () => { const k = key(); if (!inst || k !== last) { inst = make(k); last = k; } return inst; };
}

/** The main URL first, then the extra ones, without duplicates. */
export const urlList = (main: string, extra: readonly string[] | undefined): string[] => [...new Set([main, ...(extra ?? [])])];

const missing = (what: string) => Promise.reject(new Error("chain reader has no " + what));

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
  tokenBalance(account: Parameters<NonNullable<CoreChainReader["tokenBalance"]>>[0], token: Parameters<NonNullable<CoreChainReader["tokenBalance"]>>[1]) {
    const c = this.c();
    return c.tokenBalance ? c.tokenBalance(account, token) : missing("tokenBalance");
  }
  accountFunds(account: Parameters<NonNullable<CoreChainReader["accountFunds"]>>[0]) {
    const c = this.c();
    return c.accountFunds ? c.accountFunds(account) : missing("accountFunds");
  }
  /** R5: UserOperationEvent logs, so the core can attribute every used leaf (ours / foreign / unverified). */
  landedUserOps(account: Parameters<NonNullable<CoreChainReader["landedUserOps"]>>[0]) {
    const c = this.c();
    return c.landedUserOps ? c.landedUserOps(account) : missing("landedUserOps");
  }
  /** E-03: a used leaf counts only with its EntryPoint event; without the method nothing is proven. */
  leafUseEvidence(...[account, epoch, leaves]: Parameters<NonNullable<CoreChainReader["leafUseEvidence"]>>) {
    const c = this.c();
    return c.leafUseEvidence ? c.leafUseEvidence(account, epoch, leaves) : Promise.resolve(leaves.map(() => null));
  }
  /** C-03: the account's key read on the main RPC and every fallback. */
  crossCheckedAccountState(account: Parameters<NonNullable<CoreChainReader["crossCheckedAccountState"]>>[0]) {
    const c = this.c();
    return c.crossCheckedAccountState ? c.crossCheckedAccountState(account) : missing("crossCheckedAccountState");
  }
  /** R5: block height and chain-wide inclusions, so the core can tell a censoring bundler from a stalled chain. */
  blockNumber() { const c = this.c(); return c.blockNumber ? c.blockNumber() : missing("blockNumber"); }
  userOpsLandedSince(fromBlock: bigint) { const c = this.c(); return c.userOpsLandedSince ? c.userOpsLandedSince(fromBlock) : missing("userOpsLandedSince"); }
  /** R5: asks the chain whether it would accept a signed op that every bundler refused. */
  simulateHandleOps(op: Parameters<NonNullable<CoreChainReader["simulateHandleOps"]>>[0]) {
    const c = this.c();
    return c.simulateHandleOps ? c.simulateHandleOps(op) : missing("simulateHandleOps");
  }
}

/**
 * R5: the bundlers from settings (main URL, then the extra ones) behind the core's FailoverBundler, so a signed op is
 * handed unchanged to the next bundler when one fails, refuses or censors it. The list follows settings changes.
 */
export class SettingsFailoverBundler extends FailoverBundler {
  constructor(list: () => BundlerClient[]) {
    super(list());
    Object.defineProperty(this, "clients", { get: list, enumerable: true, configurable: true });
  }
}

export function createWalletCore(deps: CoreDeps): WalletCore {
  const chain = current(() => JSON.stringify(urlList(deps.network().rpcUrl, deps.network().rpcFallbackUrls)), (k) => {
    const [main, ...fallbackUrls] = JSON.parse(k) as string[];
    return new RpcChainReader(main!, rpcFetch, undefined, undefined, {}, { fallbackUrls, expectedChainId: QMS_TESTNET_CHAIN_ID });
  });
  const bundlers = current(() => JSON.stringify(urlList(deps.network().bundlerUrl, deps.network().bundlerUrls)), (k) =>
    (JSON.parse(k) as string[]).map((u) => new RpcBundlerClient(u, rpcFetch)));
  return new WalletCore({
    storage: coreStorage(deps.storage),
    chain: new SettingsChainReader(chain),
    bundlers: [new SettingsFailoverBundler(bundlers)],
    chainId: deps.network().chainId,
    // QMS Testnet 2 makes a block every ~1-2 s: poll the receipt often so a landed send shows up right away.
    receiptPollMs: 1_500,
    ...(deps.onKdfProgress ? { onKdfProgress: deps.onKdfProgress } : {}),
  });
}

export function createChainReader(deps: CoreDeps): ChainReader {
  return new RpcChain(deps.network);
}

export { CoreError, WalletCore } from "@qms-pq/wallet-core";
export type { AccountInfo, AccountStatus, GasQuote, LeafStatus, SendResult, RotationResult, CoreErrorCode } from "@qms-pq/wallet-core";
export * from "./types";
