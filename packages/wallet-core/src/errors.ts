export type CoreErrorCode =
  | "BAD_PASSPHRASE" | "BAD_BACKUP" | "LOCKED" | "KEYS_EXHAUSTED"
  | "INVALID_INPUT" | "WEAK_PASSPHRASE" | "NO_VAULT" | "VAULT_EXISTS" | "CORRUPTED" | "NOT_FOUND" | "LEAF_STATE"
  | "ROLLBACK_DETECTED" | "LEAF_REUSE_REFUSED" | "ZERO_FEE" | "PREFUND_UNAVAILABLE" | "FEE_CHANGED" | "GAS_LIMIT" | "CANCEL_GAS_CAPPED" | "DAILY_LIMIT" | "ROTATION_PENDING_FOREIGN" | "BACKUP_REQUIRED" | "KEY_MISMATCH" | "CONCURRENT_WRITE" | "CHAIN" | "BUNDLER" | "GAS_CAP";

/**
 * Every failure the core raises. BAD_PASSPHRASE: the vault passphrase is wrong or the vault was modified.
 * BAD_BACKUP: the backup's passphrase is wrong, or it is tampered, truncated or not a backup. KEYS_EXHAUSTED: the
 * key's ordinary leaves are used up (only the rotation reserve, or nothing, is left); rotate the key.
 * ZERO_FEE: the bundler quoted maxFeePerGas 0 (or a fee that is not a valid integer). The core refuses it whether or
 * not a paymaster is involved (it never uses one), so nothing was signed or sent.
 */
export class CoreError extends Error {
  readonly code: CoreErrorCode;
  constructor(code: CoreErrorCode, message: string) {
    super(message);
    this.name = "CoreError";
    this.code = code;
  }
}

/** @deprecated use CoreError */
export const WalletError = CoreError;
export type WalletError = CoreError;
export type WalletErrorCode = CoreErrorCode;

export const fail = (code: CoreErrorCode, message: string): never => { throw new CoreError(code, message); };
