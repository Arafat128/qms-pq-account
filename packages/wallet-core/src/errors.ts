export type CoreErrorCode =
  | "BAD_PASSPHRASE" | "BAD_BACKUP" | "LOCKED" | "KEYS_EXHAUSTED"
  | "INVALID_INPUT" | "WEAK_PASSPHRASE" | "NO_VAULT" | "VAULT_EXISTS" | "CORRUPTED" | "NOT_FOUND" | "LEAF_STATE"
  | "ROLLBACK_DETECTED" | "LEAF_REUSE_REFUSED" | "ZERO_FEE" | "PREFUND_UNAVAILABLE" | "FEE_CHANGED" | "GAS_LIMIT" | "CANCEL_GAS_CAPPED" | "ROTATION_GAS_CAPPED" | "DAILY_LIMIT" | "ROTATION_PENDING_FOREIGN" | "BACKUP_REQUIRED" | "KEY_MISMATCH" | "CONCURRENT_WRITE" | "CHAIN" | "BUNDLER" | "GAS_CAP" | "FOREIGN_SIGNER" | "INSUFFICIENT_FUNDS" | "LEAF_UNVERIFIED" | "PENDING_MAY_LAND" | "CHAIN_UNCONFIRMED";

/**
 * Every failure the core raises. BAD_PASSPHRASE: the vault passphrase is wrong or the vault was modified.
 * BAD_BACKUP: the backup's passphrase is wrong, or it is tampered, truncated or not a backup. KEYS_EXHAUSTED: the
 * key's ordinary leaves are used up (only the rotation reserve, or nothing, is left); rotate the key.
 * ZERO_FEE: the bundler quoted maxFeePerGas 0 (or a fee that is not a valid integer). The core refuses it whether or
 * not a paymaster is involved (it never uses one), so nothing was signed or sent.
 * FOREIGN_SIGNER (R5-1): leaves of this key were used on chain by something this install did not sign; ordinary sends
 * pause until the owner acknowledges them (acknowledgeForeignLeaves) or rotates the key.
 * LEAF_UNVERIFIED (R5 review): a leaf of this key was used on chain but the evidence of who used it is incomplete
 * (logs unreadable, no event for it, or a self-bundle that could not be confirmed). Not proof of a compromise, but not
 * confirmed safe: ordinary sends pause until a later check shows it was this wallet's op, or the owner acknowledges it.
 * INSUFFICIENT_FUNDS (R5): the prefund check read the account's balance and EntryPoint deposit, and they cannot cover
 * this op (plus pending sends). Distinct from PREFUND_UNAVAILABLE: the balance or deposit could not be read or was
 * invalid (network, RPC or reader failure), so nothing is known about the funds. Neither signs anything.
 */
export class CoreError extends Error {
  readonly code: CoreErrorCode;
  constructor(code: CoreErrorCode, message: string) {
    super(message);
    this.name = "CoreError";
    this.code = code;
  }
}

/**
 * R4-06: the bundler definitely refused a UserOp (an HTTP 200 JSON-RPC error with an ERC-4337 rejection code or an
 * AAxx reason), so the signed op cannot land through it. Every other send failure means the op may still land.
 */
export class BundlerRejection extends CoreError {
  readonly rejected = true;
  readonly rpcCode?: number;
  constructor(message: string, rpcCode?: number) {
    super("BUNDLER", message);
    this.rpcCode = rpcCode;
  }
}

/** R4-06: a send failure after which the op may still land (RpcBundlerClient), even if its text carries an AAxx reason. */
export class BundlerUncertain extends CoreError {
  readonly uncertain = true;
  constructor(message: string) { super("BUNDLER", message); }
}

/** @deprecated use CoreError */
export const WalletError = CoreError;
export type WalletError = CoreError;
export type WalletErrorCode = CoreErrorCode;

export const fail = (code: CoreErrorCode, message: string): never => { throw new CoreError(code, message); };

/** Marks an error thrown by a send before any signature was produced, so a caller can safely offer the same review again. */
const NOTHING_SIGNED = Symbol("qms.nothingSigned");
export function markNothingSigned<T>(e: T): T {
  if (e !== null && typeof e === "object") { try { Object.defineProperty(e, NOTHING_SIGNED, { value: true }); } catch { /* frozen error */ } }
  return e;
}
export function isNothingSigned(e: unknown): boolean {
  return e !== null && typeof e === "object" && (e as Record<symbol, unknown>)[NOTHING_SIGNED] === true;
}
