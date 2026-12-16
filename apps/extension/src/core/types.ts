import type { Hex } from "../shared/validate";
export type { Hex };

/** chrome.storage-style key-value store (JSON values). */
export interface StorageAdapter {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

/** Plain RPC reads the UI needs beside the core (balances, contract checks). */
export interface ChainReader {
  getBalance(address: Hex): Promise<bigint>;
  getGasPrice(): Promise<bigint>;
  isContract(address: Hex): Promise<boolean>;
  getChainId(): Promise<number>;
}

export interface CoreNetwork {
  chainId: number; rpcUrl: string; bundlerUrl: string;
  /** R5: backup RPCs of chain 19480, used by the core's log scan when the main RPC fails or rate limits. */
  rpcFallbackUrls?: string[];
  /** R5: extra bundlers tried after bundlerUrl. */
  bundlerUrls?: string[];
}

export interface CoreDeps {
  storage: StorageAdapter;
  network: () => CoreNetwork;
  onKdfProgress?: (fraction: number) => void;
}
