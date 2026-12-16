import type { Hex } from "../shared/validate";
export type { Hex };

export type AccountId = string;

export interface StorageAdapter {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface AccountInfo { id: AccountId; label: string }
export interface LeafStatus { used: number; total: number; warn: boolean }
export interface SendParams { accountId: AccountId; to: Hex; valueWei: bigint; data: Hex }
export interface SendResult { userOpHash: Hex; txHash: Hex; leaf: number }
export interface GasEstimate { gasLimit: bigint; maxFeePerGasWei: bigint; feeWei: bigint }
export interface RotationPlan { accountId: AccountId; used: number; total: number; remaining: number; recommended: boolean; summary: string }
export interface RotationResult { accountId: AccountId; txHash: Hex }
export interface CoreNetwork { chainId: number; rpcUrl: string; bundlerUrl: string }

export interface WalletCore {
  createVault(pass: string): Promise<void>;
  unlock(pass: string): Promise<void>;
  lock(): Promise<void> | void;
  isLocked(): boolean;
  listAccounts(): Promise<AccountInfo[]>;
  createAccount(label: string): Promise<AccountInfo>;
  getAddress(id: AccountId): Promise<Hex>;
  getLeafStatus(id: AccountId): Promise<LeafStatus>;
  buildAndSend(params: SendParams): Promise<SendResult>;
  exportBackup(pass: string): Promise<string>;
  importBackup(blob: string, pass: string): Promise<void>;
  planRotation(id: AccountId): Promise<RotationPlan>;
  executeRotation(id: AccountId): Promise<RotationResult>;
  estimate?(params: SendParams): Promise<GasEstimate>;
}

export interface ChainReader {
  getBalance(address: Hex): Promise<bigint>;
  getGasPrice(): Promise<bigint>;
  isContract(address: Hex): Promise<boolean>;
  getChainId(): Promise<number>;
}

export interface CoreDeps { storage: StorageAdapter; network: () => CoreNetwork }

export type CoreErrorCode = "NO_VAULT" | "VAULT_EXISTS" | "LOCKED" | "BAD_PASSPHRASE" | "BAD_BACKUP" | "UNKNOWN_ACCOUNT" | "KEYS_EXHAUSTED" | "TOO_MANY_ACCOUNTS" | "SEND_FAILED";

export class CoreError extends Error {
  constructor(public readonly code: CoreErrorCode, message?: string) {
    super(message ?? code);
    this.name = "CoreError";
  }
}
