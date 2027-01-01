import { decodeErc20Call, findKnownToken, type TokenInfo } from "./tokens";

export type ActivityKind =
  | "send"
  | "receive"
  | "swap"
  | "liquidity-add"
  | "liquidity-remove"
  | "approval"
  | "transfer"
  | "contract"
  | "daily-limit"
  | "rotation"
  | "rotation-proposed"
  | "rotation-cancelled";

export interface ClassifiedTx {
  kind: ActivityKind;
  method?: string;
  token?: string | null;
  symbol?: string;
  decimals?: number | null;
  tokenAmount?: string;
  unlimited?: boolean;
  spender?: string;
}

const SWAP_SELECTORS: Record<string, string> = {
  "0x7ff36ab5": "Swap QMS for tokens",
  "0x18cbafe5": "Swap tokens for QMS",
  "0x38ed1739": "Swap tokens",
  "0x4a25d94a": "Swap tokens for exact QMS",
  "0x8803dbee": "Swap tokens for exact tokens",
  "0xfb3bdb41": "Swap QMS for exact tokens",
  "0xb6f9de95": "Swap QMS for tokens",
  "0x791ac947": "Swap tokens for QMS",
  "0x5c11d795": "Swap tokens",
  "0x04e45aaf": "Swap tokens",
  "0xb858183f": "Swap tokens",
  "0x5023b4df": "Swap tokens",
  "0x09b8b346": "Swap tokens",
  "0x414bf389": "Swap tokens",
  "0xc04b8d59": "Swap tokens",
  "0x3593564c": "Swap tokens",
};

const LIQUIDITY_ADD_SELECTORS: Record<string, string> = {
  "0xe8e33700": "Add liquidity",
  "0xf305d719": "Add QMS liquidity",
  "0x88316456": "Add liquidity",
  "0x219f5d17": "Increase liquidity",
};

const LIQUIDITY_REMOVE_SELECTORS: Record<string, string> = {
  "0xbaa2abde": "Remove liquidity",
  "0x02751cec": "Remove QMS liquidity",
  "0xaf2979eb": "Remove QMS liquidity",
  "0x2195995c": "Remove liquidity",
  "0xded9382a": "Remove QMS liquidity",
  "0x5b0d5984": "Remove QMS liquidity",
  "0x0c49ccbe": "Decrease liquidity",
  "0xfc6f7865": "Collect liquidity fees",
};

const APPROVAL_SELECTORS: Record<string, string> = {
  "0x095ea7b3": "Approve token",
  "0x39509351": "Increase allowance",
  "0xa457c2d7": "Decrease allowance",
  "0xa22cb465": "Approve collection",
};

const TRANSFER_SELECTORS: Record<string, string> = {
  "0xa9059cbb": "Token transfer",
  "0x23b872dd": "Token transfer",
};

const WRAP_SELECTORS: Record<string, string> = {
  "0xd0e30db0": "Wrap QMS",
  "0x2e1a7d4d": "Unwrap WQMS",
};

// Event log topic0 signatures
export const TOPIC_SWAP_V2 = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
export const TOPIC_SWAP_V3 = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
export const TOPIC_MINT_V2 = "0x4c209b5fc8ad50758f13e2e1088ba56a560dff690a1c6fef26394f4c03821c4f";
export const TOPIC_BURN_V2 = "0xdccd412f0b1252819cb1fd330b93224ca42612892bb3f4f789976e6d81936496";
export const TOPIC_APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
export const TOPIC_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const TOPIC_DEPOSIT = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
export const TOPIC_WITHDRAWAL = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";

/** Classifies an outgoing wallet call from its calldata, target, and known tokens. */
export function classifyCalldata(input: {
  to: string;
  valueWei: bigint;
  data?: string | null;
  tokens?: readonly TokenInfo[];
}): ClassifiedTx {
  const raw = (input.data ?? "0x").trim();
  const hasData = raw.length >= 10 && raw.startsWith("0x");
  if (!hasData) return { kind: "send" };

  const sel = raw.slice(0, 10).toLowerCase();
  const known = findKnownToken(input.to, input.tokens);

  const erc20 = decodeErc20Call(raw);
  if (erc20) {
    if (erc20.kind === "approve" || erc20.kind === "increaseAllowance" || erc20.kind === "decreaseAllowance" || erc20.kind === "setApprovalForAll") {
      return {
        kind: "approval",
        method: APPROVAL_SELECTORS[sel] ?? "Approve token",
        token: input.to,
        symbol: known?.symbol,
        decimals: known ? known.decimals : null,
        ...(erc20.kind === "setApprovalForAll" ? {} : { tokenAmount: erc20.amount.toString() }),
        unlimited: erc20.unlimited,
        spender: erc20.target,
      };
    }
    return {
      kind: "transfer",
      method: TRANSFER_SELECTORS[sel] ?? "Token transfer",
      token: input.to,
      symbol: known?.symbol,
      decimals: known ? known.decimals : null,
      tokenAmount: erc20.amount.toString(),
      spender: erc20.target,
    };
  }

  if (SWAP_SELECTORS[sel]) return { kind: "swap", method: SWAP_SELECTORS[sel] };
  if (LIQUIDITY_ADD_SELECTORS[sel]) return { kind: "liquidity-add", method: LIQUIDITY_ADD_SELECTORS[sel] };
  if (LIQUIDITY_REMOVE_SELECTORS[sel]) return { kind: "liquidity-remove", method: LIQUIDITY_REMOVE_SELECTORS[sel] };
  if (APPROVAL_SELECTORS[sel]) {
    return {
      kind: "approval",
      method: APPROVAL_SELECTORS[sel],
      token: known ? input.to : null,
      symbol: known?.symbol,
      decimals: known ? known.decimals : null,
    };
  }
  if (TRANSFER_SELECTORS[sel]) {
    return {
      kind: "transfer",
      method: TRANSFER_SELECTORS[sel],
      token: known ? input.to : null,
      symbol: known?.symbol,
      decimals: known ? known.decimals : null,
    };
  }
  if (WRAP_SELECTORS[sel] && known?.symbol === "WQMS") {
    return {
      kind: "swap",
      method: WRAP_SELECTORS[sel],
      token: input.to,
      symbol: known.symbol,
      decimals: known.decimals,
    };
  }

  return { kind: "contract", method: sel };
}

export interface ReceiptLogLike {
  address?: string;
  topics?: string[];
  data?: string;
}

const UNLIMITED_THRESHOLD = 1n << 255n;

function topicAddress(topic?: string): string | null {
  if (!topic || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return null;
  return "0x" + topic.slice(26).toLowerCase();
}

function uintWord(data?: string): bigint | null {
  if (!data || !/^0x[0-9a-fA-F]{64,}$/.test(data)) return null;
  try { return BigInt("0x" + data.slice(2, 66)); } catch { return null; }
}

/**
 * Classifies a mined transaction from its receipt logs (used to upgrade legacy Activity items
 * or confirm complex contract interactions). Priority: Swap > Liquidity > Approval > Wrap > Transfer.
 */
export function classifyFromLogs(
  logs: readonly ReceiptLogLike[],
  accountAddress: string,
  tokens: readonly TokenInfo[] = [],
  toAddress?: string | null,
  valueWei?: bigint,
): ClassifiedTx | null {
  if (!Array.isArray(logs) || logs.length === 0) return null;
  const acct = accountAddress.toLowerCase();
  let hasSwap = false;
  let hasMint = false;
  let hasBurn = false;
  let approvalLog: ReceiptLogLike | null = null;
  let wrapMethod: string | null = null;
  let wrapToken: string | null = null;
  let outTransfer: ReceiptLogLike | null = null;

  for (const log of logs) {
    const t0 = log.topics?.[0]?.toLowerCase();
    if (!t0) continue;
    if (t0 === TOPIC_SWAP_V2 || t0 === TOPIC_SWAP_V3) { hasSwap = true; continue; }
    if (t0 === TOPIC_MINT_V2) { hasMint = true; continue; }
    if (t0 === TOPIC_BURN_V2) { hasBurn = true; continue; }
    if (t0 === TOPIC_APPROVAL && topicAddress(log.topics?.[1]) === acct && !approvalLog) {
      approvalLog = log;
      continue;
    }
    if ((t0 === TOPIC_DEPOSIT || t0 === TOPIC_WITHDRAWAL) && log.address) {
      const k = findKnownToken(log.address, tokens);
      if (k?.symbol === "WQMS") {
        wrapMethod = t0 === TOPIC_DEPOSIT ? "Wrap QMS" : "Unwrap WQMS";
        wrapToken = log.address;
      }
    }
    if (t0 === TOPIC_TRANSFER && topicAddress(log.topics?.[1]) === acct && !outTransfer) {
      outTransfer = log;
    }
  }

  if (hasSwap) return { kind: "swap", method: "Swap" };
  if (hasMint) return { kind: "liquidity-add", method: "Add liquidity" };
  if (hasBurn) return { kind: "liquidity-remove", method: "Remove liquidity" };

  if (approvalLog && approvalLog.address) {
    const known = findKnownToken(approvalLog.address, tokens);
    const amt = uintWord(approvalLog.data);
    return {
      kind: "approval",
      method: "Approve token",
      token: approvalLog.address,
      symbol: known?.symbol,
      decimals: known ? known.decimals : null,
      ...(amt !== null ? { tokenAmount: amt.toString(), unlimited: amt >= UNLIMITED_THRESHOLD } : {}),
      spender: topicAddress(approvalLog.topics?.[2]) ?? undefined,
    };
  }

  if (wrapMethod && wrapToken) {
    const known = findKnownToken(wrapToken, tokens);
    return { kind: "swap", method: wrapMethod, token: wrapToken, symbol: known?.symbol, decimals: known?.decimals ?? 18 };
  }

  if (outTransfer && outTransfer.address) {
    const known = findKnownToken(outTransfer.address, tokens);
    const amt = uintWord(outTransfer.data);
    return {
      kind: "transfer",
      method: "Token transfer",
      token: outTransfer.address,
      symbol: known?.symbol,
      decimals: known ? known.decimals : null,
      ...(amt !== null ? { tokenAmount: amt.toString() } : {}),
      spender: topicAddress(outTransfer.topics?.[2]) ?? undefined,
    };
  }

  // Non-zero native send with only EntryPoint UserOperationEvent log -> ordinary native send.
  if (valueWei !== undefined && valueWei > 0n) return { kind: "send" };
  if (toAddress && toAddress.toLowerCase() === acct) return { kind: "contract" };
  return null;
}

export const ACTIVITY_LABELS: Record<ActivityKind, string> = {
  send: "Sent",
  receive: "Received",
  swap: "Swap",
  "liquidity-add": "Liquidity Added",
  "liquidity-remove": "Liquidity Removed",
  approval: "Approval",
  transfer: "Transfer",
  contract: "Contract Interaction",
  "daily-limit": "Daily Limit",
  rotation: "Key Rotated",
  "rotation-proposed": "Key Rotation Proposed",
  "rotation-cancelled": "Key Rotation Cancelled",
};
