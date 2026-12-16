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

export interface CoreNetwork { chainId: number; rpcUrl: string; bundlerUrl: string }

export interface CoreDeps {
  storage: StorageAdapter;
  network: () => CoreNetwork;
  onKdfProgress?: (fraction: number) => void;
}
