/** User-facing text for every wallet-core CoreError code. Internal details never reach the UI. */
export const CORE_ERROR_MESSAGES: Record<string, string> = {
  BAD_PASSPHRASE: "Incorrect password",
  BAD_BACKUP: "Wrong recovery phrase, or this isn't a valid wallet backup",
  LOCKED: "Your wallet is locked",
  NO_VAULT: "Create or restore a wallet first",
  VAULT_EXISTS: "A wallet already exists in this browser",
  NOT_FOUND: "Account not found",
  WEAK_PASSPHRASE: "That password is too weak. Use at least 12 characters with a mix of letters, numbers or symbols.",
  ROLLBACK_DETECTED: "This wallet's key counter was behind the chain, usually because another device or an older copy of this wallet signed. Nothing was signed, and the wallet has skipped past the used keys. Review the transaction and send again.",
  BACKUP_REQUIRED: "A new signing key is ready, but your backup doesn't contain it yet. Download a fresh encrypted backup, then continue the rotation.",
  DAILY_LIMIT: "This amount is more than the account can still send today. Nothing was signed. Send less, or wait for the limit to reset at 00:00 UTC.",
  PREFUND_UNAVAILABLE: "Balance unavailable: the wallet couldn't read this account's balance and deposit, so nothing was signed. Check your connection or the RPC setting, then try again.",
  INSUFFICIENT_FUNDS: "Not enough QMS to cover the amount, the maximum network fee and any sends still pending. Nothing was signed.",
  FOREIGN_SIGNER: "Ordinary sends are paused: this account's key was used on chain by a transaction this wallet didn't sign. Nothing was signed. Open the security review to rotate the key, or to confirm it was your other device.",
  FEE_CHANGED: "The network fee rose above what an earlier signed key-rotation step pays, and the network didn't take it. Nothing new was signed. Try again later, or confirm signing a new one, which uses another one-time key.",
  CHAIN_UNCONFIRMED: "The network reports one-time keys of this account as used, but no transaction on chain shows it. Nothing was signed and no keys were skipped. Try again later, or add a backup RPC in Settings. Recover from chain cannot confirm those keys either, so do not use it for this.",
  ZERO_FEE: "The bundler quoted a zero network fee, which this account refuses. Nothing was signed. Try again shortly, or check the bundler setting.",
  CANCEL_GAS_CAPPED: "Network fees are too high for this account's rotation gas cap right now, so the cancel wasn't signed. Nothing was signed. Retry shortly; the Key rotation screen shows the highest fee at which a cancel still fits.",
  ROTATION_GAS_CAPPED: "Network fees are too high for this account's rotation gas cap right now, so this key-rotation step wasn't signed. Nothing was signed. Retry shortly; the Key rotation screen shows the highest fee at which a proposal still fits.",
  GAS_LIMIT: "The network asked for more gas than your account allows. Nothing was signed. Try again later.",
  GAS_CAP: "The maximum network fee for this transaction is above the account's per-transaction fee cap, so nothing was signed. Try again when fees are lower.",
  ROTATION_PENDING_FOREIGN: "A key change you didn't start is pending on this account. Cancel it on the Key rotation screen before doing anything else.",
  KEYS_EXHAUSTED: "This account has used all 1,008 one-time keys for ordinary transactions. Rotate to a new key to keep using it.",
  KEY_MISMATCH: "The account's on-chain key isn't one this wallet holds, so signing is blocked. Restore your newest backup.",
  CORRUPTED: "The stored wallet data failed its integrity check. Restore from your encrypted backup.",
  LEAF_STATE: "This wallet's record of which one-time keys it used is damaged or missing, so it won't sign until the record is rebuilt. Nothing was signed. Use \"Recover from chain\" on the Key rotation screen.",
  LEAF_REUSE_REFUSED: "The wallet refused to sign so it can't reuse a one-time key. Nothing was signed. Close other wallet windows and try again.",
  CONCURRENT_WRITE: "The wallet refused to sign so it can't reuse a one-time key. Nothing was signed. Close other wallet windows and try again.",
  CHAIN: "Couldn't read the QMS network. Check your connection or the RPC setting.",
  BUNDLER: "The bundler couldn't process the transaction. Try again in a moment.",
  INVALID_INPUT: "That request isn't valid.",
  PENDING_MAY_LAND: "This send could still go through. Wait, or resend it.",
  LEAF_UNVERIFIED: "Sends are paused: the wallet couldn't confirm who used some of this account's one-time keys on chain. This isn't proof of a problem, but it isn't confirmed safe either. Nothing was signed. Check again later, add a backup RPC in Settings, or open the security review.",
};

const RATE_LIMITED = /rate limit/i;
// Only a bundler's EntryPoint refusal (AA21) is matched by text; the core's own funds refusals carry their own codes.
const UNFUNDED = /\bAA21\b|didn.t pay prefund/i;
// Bundler requests made while preparing a send, before anything is signed.
const PREPARE_CALL = /^(eth_estimateUserOperationGas|pimlico_getUserOperationGasPrice): /;
// Free-plan bundler waking up from idle (Render 502/503/504 or proxy 503 while Alto starts).
const COLD_START = /^(eth_estimateUserOperationGas|pimlico_getUserOperationGasPrice): HTTP 50[234]\b/;
// The bundler answered with another server error (e.g. HTTP 500): it is reachable, but could not finish.
const ANSWERED_5XX = /^(eth_estimateUserOperationGas|pimlico_getUserOperationGasPrice): HTTP 5\d\d/;
// fetch itself failed (connection refused, bundler stopped, offline).
const UNREACHABLE = /could not reach the endpoint/;
const RATE_LIMIT_REPLY = /rate limit|too many requests|HTTP 429/i;

/** Maps a core error (code + internal message) to a stable code and safe text for the UI. */
export function describeCoreError(code: string, detail: string): { code: string; message: string } {
  if (code === "BUNDLER" && (/PQ Wallet v1\.2\.1/i.test(detail) || (/preVerificationGas/i.test(detail) && /not enough|below the minimum|underpriced|too low/i.test(detail)))) {
    return { code: "WALLET_UPDATE_REQUIRED", message: "Update PQ Wallet to v1.2.1. This key-rotation step was rejected, and no new one-time key was used." };
  }
  if (code === "BUNDLER" && UNFUNDED.test(detail)) {
    return { code: "INSUFFICIENT_FUNDS", message: "This account doesn't hold enough QMS to pay the network fee. Send QMS to its address first." };
  }
  if (code === "INVALID_INPUT" && /not deployed yet/.test(detail)) {
    return { code: "NOT_DEPLOYED", message: "This account isn't deployed yet, so it can't propose a key rotation. Make your first send to deploy it, then rotate its key. Nothing was signed." };
  }
  if (code === "CORRUPTED" && /pending-send record/.test(detail)) {
    return { code: "PENDING_RECORD_DAMAGED", message: "This account's record of sends still waiting is damaged, so sends are paused. Nothing was signed. Use Recover from chain to rebuild it from this wallet's stored transactions and the chain." };
  }
  // E-05: an ordinary send refused because the fee rose above the reviewed maximum.
  if (code === "FEE_CHANGED" && /reviewed maximum/.test(detail)) {
    return { code: "FEE_CHANGED", message: "The network fee rose above the maximum fee you reviewed. Nothing was signed. Review the transaction again to see the new fee." };
  }
  if (code === "LEAF_UNVERIFIED" && /RPCs disagree/.test(detail)) {
    return { code: "LEAF_UNVERIFIED", message: "Your network sources disagree, so sends are paused until they match. Nothing was signed. Try again later." };
  }
  if (code === "BUNDLER" && UNREACHABLE.test(detail)) {
    return { code: "BUNDLER", message: "Couldn't reach the bundler service. Check your internet connection or try again in a moment." };
  }
  if (code === "BUNDLER" && COLD_START.test(detail)) {
    return { code: "BUNDLER_ESTIMATE_FAILED", message: "The bundler is waking up. Nothing was signed. Wait a few seconds and try again." };
  }
  if (code === "BUNDLER" && ANSWERED_5XX.test(detail)) {
    return { code: "BUNDLER_ESTIMATE_FAILED", message: "The bundler couldn't estimate this transaction. Nothing was signed. Check your balance and transaction details, then try again." };
  }
  if (code === "BUNDLER" && PREPARE_CALL.test(detail) && RATE_LIMIT_REPLY.test(detail)) {
    return { code: "RATE_LIMITED", message: "The bundler is rate limiting requests. Nothing was signed. Try again in a minute." };
  }
  // A JSON-RPC error reply to the estimate can be a real refusal (the call would fail), so don't call it temporary.
  if (code === "BUNDLER" && PREPARE_CALL.test(detail) && !/did not answer before the timeout/.test(detail)) {
    return { code: "BUNDLER_ESTIMATE_FAILED", message: "The bundler couldn't estimate this transaction: it answered with an error, which can mean the transaction would fail. Nothing was signed. Check the transaction, then try again." };
  }
  if (code === "CHAIN" && RATE_LIMITED.test(detail)) {
    return { code: "RATE_LIMITED", message: "The RPC endpoint is rate limiting requests. Nothing was signed. Try again in a minute or set your own RPC in Settings." };
  }
  return { code, message: CORE_ERROR_MESSAGES[code] ?? "The wallet couldn't complete that." };
}
