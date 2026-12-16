// The single swap point between the mock and the real wallet core (packages/wallet-core).
import { MockChain, RpcChain } from "./chain";
import { MockWalletCore } from "./mockCore";
import type { ChainReader, CoreDeps, WalletCore } from "./types";

export type CoreKind = "mock" | "real";
export const CORE_KIND: CoreKind = "mock";

export function createWalletCore(deps: CoreDeps): WalletCore {
  return new MockWalletCore(deps.storage);
}

export function createChainReader(deps: CoreDeps): ChainReader {
  return CORE_KIND === "mock" ? new MockChain() : new RpcChain(deps.network);
}

export * from "./types";
