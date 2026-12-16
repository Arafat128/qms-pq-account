/** User-facing text for every wallet-core CoreError code. Internal details never reach the UI. */
export const CORE_ERROR_MESSAGES: Record<string, string> = {
  BAD_PASSPHRASE: "Incorrect passphrase",
  BAD_BACKUP: "Wrong passphrase, or this isn't a valid wallet backup",
  LOCKED: "Your wallet is locked",
  NO_VAULT: "Create or restore a wallet first",
  VAULT_EXISTS: "A wallet already exists in this browser",
  NOT_FOUND: "Account not found",
  WEAK_PASSPHRASE: "That passphrase is too weak. Use at least 12 characters; four or more random words work well.",
  ROLLBACK_DETECTED: "This wallet's key counter was behind the chain, usually because another device or an older copy of this wallet signed. Nothing was signed, and the wallet has skipped past the used keys. Review the transaction and send again.",
  BACKUP_REQUIRED: "A new signing key is ready, but your backup doesn't contain it yet. Download a fresh encrypted backup, then continue the rotation.",
  DAILY_LIMIT: "This amount is more than the account can still send today. Nothing was signed. Send less, or wait for the limit to reset at 00:00 UTC.",
  PREFUND_UNAVAILABLE: "The wallet couldn't check this account's balance and deposit, so nothing was signed. Check your connection or the RPC setting, then try again.",
  FEE_CHANGED: "The network fee changed while this transaction was being prepared, so nothing was signed. Review it and send again.",
  ZERO_FEE: "The bundler quoted a zero network fee, which this account refuses. Nothing was signed. Try again shortly, or check the bundler setting.",
  CANCEL_GAS_CAPPED: "Network fees are too high for this account's gas cap right now, so the cancel wasn't signed. Retry shortly, or top up the account or use a sponsor.",
  GAS_LIMIT: "This transaction needs more gas than the bundler allows for one transaction, so nothing was signed. Try again later or contact support.",
  GAS_CAP: "The maximum network fee for this transaction is above the account's per-transaction fee cap, so nothing was signed. Try again when fees are lower.",
  ROTATION_PENDING_FOREIGN: "A key change you didn't start is pending on this account. Cancel it on the Key rotation screen before doing anything else.",
  KEYS_EXHAUSTED: "This account has used all 1,008 one-time keys for ordinary transactions. Rotate to a new key to keep using it.",
  KEY_MISMATCH: "The account's on-chain key isn't one this wallet holds, so signing is blocked. Restore your newest backup.",
  CORRUPTED: "The stored wallet data failed its integrity check. Restore from your encrypted backup.",
  LEAF_STATE: "The wallet refused to sign so it can't reuse a one-time key. Nothing was signed. Close other wallet windows and try again.",
  LEAF_REUSE_REFUSED: "The wallet refused to sign so it can't reuse a one-time key. Nothing was signed. Close other wallet windows and try again.",
  CONCURRENT_WRITE: "The wallet refused to sign so it can't reuse a one-time key. Nothing was signed. Close other wallet windows and try again.",
  CHAIN: "Couldn't read the QMS network. Check your connection or the RPC setting.",
  BUNDLER: "The bundler couldn't process the transaction. Make sure it's running, then try again.",
  INVALID_INPUT: "That request isn't valid.",
};

const RATE_LIMITED = /rate limit/i;
const UNFUNDED = /AA21|didn't pay prefund|didn.t pay prefund|insufficient funds/i;

/** Maps a core error (code + internal message) to a stable code and safe text for the UI. */
export function describeCoreError(code: string, detail: string): { code: string; message: string } {
  if ((code === "BUNDLER" || code === "CHAIN") && UNFUNDED.test(detail)) {
    return { code: "INSUFFICIENT_FUNDS", message: "This account doesn't hold enough QMS to pay the network fee. Send QMS to its address first." };
  }
  if (code === "CHAIN" && RATE_LIMITED.test(detail)) {
    return { code: "RATE_LIMITED", message: "The RPC endpoint is rate limiting requests. Nothing was signed. Try again in a minute or set your own RPC in Settings." };
  }
  return { code, message: CORE_ERROR_MESSAGES[code] ?? "The wallet couldn't complete that." };
}
