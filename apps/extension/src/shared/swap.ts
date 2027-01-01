import { DEFAULT_TOKENS, type TokenInfo } from "./tokens";
import { formatCompactUnits, formatUnits, validateAddress } from "./validate";

export const QWAP_ROUTER_ADDRESS = "0x59Ca63b6C1e0B42377edB27d93AA9c1a211f1cb1" as const;
export const QWAP_FACTORY_ADDRESS = "0x2654735749D263ae355565a448d75c7D4184646b" as const;
export const WQMS_ADDRESS = "0x9AA510295aC664A3d5A3182a3eFe959DE2B12c34" as const;

export const SWAP_SLIPPAGE_PRESETS_BPS = [10, 50, 100] as const;
export type SlippageBps = (typeof SWAP_SLIPPAGE_PRESETS_BPS)[number];
export const DEFAULT_SLIPPAGE_BPS: SlippageBps = 50;
export const SWAP_DEADLINE_SECONDS = 20 * 60;

/** Built-in tokens supported by the in-wallet QWAP swap. */
export const SWAP_TOKENS: readonly TokenInfo[] = DEFAULT_TOKENS;

export const APPROVE_SELECTOR = "0x095ea7b3";
export const ALLOWANCE_SELECTOR = "0xdd62ed3e";
export const GET_PAIR_SELECTOR = "0xe6a43905";
export const GET_AMOUNTS_OUT_SELECTOR = "0xd06ca61f";
export const SWAP_EXACT_TOKENS_SELECTOR = "0x38ed1739";

const MAX_UINT256 = (1n << 256n) - 1n;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export function isAllowedSlippageBps(bps: unknown): bps is SlippageBps {
  return typeof bps === "number" && (SWAP_SLIPPAGE_PRESETS_BPS as readonly number[]).includes(bps);
}

export function findSwapToken(address: string): TokenInfo | null {
  const low = address.toLowerCase();
  return SWAP_TOKENS.find((t) => t.address.toLowerCase() === low) ?? null;
}

function padAddress(address: string): string {
  const check = validateAddress(address);
  if (!check.ok) throw new Error("Invalid address");
  return check.address.slice(2).toLowerCase().padStart(64, "0");
}

function padUint256(value: bigint): string {
  if (value < 0n || value > MAX_UINT256) throw new Error("uint256 out of range");
  return value.toString(16).padStart(64, "0");
}

/**
 * Builds the QWAP swap path for two built-in tokens:
 * - Direct [tokenIn, tokenOut] if either side is WQMS or if a direct pair exists.
 * - 2-hop [tokenIn, WQMS, tokenOut] otherwise.
 */
export function buildSwapPath(tokenIn: string, tokenOut: string, directPairExists = false): string[] {
  const a = findSwapToken(tokenIn);
  const b = findSwapToken(tokenOut);
  if (!a || !b) throw new Error("Only built-in tokens are supported for in-wallet swaps.");
  if (a.address.toLowerCase() === b.address.toLowerCase()) {
    throw new Error("Choose two different tokens to swap.");
  }
  const wqmsLow = WQMS_ADDRESS.toLowerCase();
  if (a.address.toLowerCase() === wqmsLow || b.address.toLowerCase() === wqmsLow || directPairExists) {
    return [a.address, b.address];
  }
  return [a.address, WQMS_ADDRESS, b.address];
}

/** Computes minimum output amount after applying slippage in basis points (10 = 0.1%, 50 = 0.5%, 100 = 1%). */
export function computeMinOut(amountOut: bigint, slippageBps: number): bigint {
  if (amountOut < 0n) throw new Error("amountOut must be non-negative");
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) {
    throw new Error("slippageBps out of range");
  }
  return (amountOut * BigInt(10_000 - slippageBps)) / 10_000n;
}

/** Returns true when current router allowance is below the exact input amount. */
export function needsApproval(allowance: bigint, amountIn: bigint): boolean {
  return amountIn > 0n && allowance < amountIn;
}

/** ERC-20 approve(address spender, uint256 amount) — exact amount, never unlimited. */
export function encodeApprove(spender: string, amount: bigint): `0x${string}` {
  return (APPROVE_SELECTOR + padAddress(spender) + padUint256(amount)) as `0x${string}`;
}

/** ERC-20 allowance(address owner, address spender). */
export function encodeAllowance(owner: string, spender: string): `0x${string}` {
  return (ALLOWANCE_SELECTOR + padAddress(owner) + padAddress(spender)) as `0x${string}`;
}

/** Uniswap V2 Factory getPair(address tokenA, address tokenB). */
export function encodeGetPair(tokenA: string, tokenB: string): `0x${string}` {
  return (GET_PAIR_SELECTOR + padAddress(tokenA) + padAddress(tokenB)) as `0x${string}`;
}

/** Decodes a 32-byte ABI address word; returns null for the zero address or malformed hex. */
export function decodeAddressWord(hex: unknown): string | null {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hex)) return null;
  const addr = "0x" + hex.slice(26);
  if (addr.toLowerCase() === ZERO_ADDRESS) return null;
  const check = validateAddress(addr);
  return check.ok ? check.address : null;
}

/** Uniswap V2 Router getAmountsOut(uint256 amountIn, address[] path). */
export function encodeGetAmountsOut(amountIn: bigint, path: readonly string[]): `0x${string}` {
  if (amountIn <= 0n) throw new Error("amountIn must be greater than zero");
  if (path.length < 2) throw new Error("path must have at least 2 tokens");
  const head = padUint256(amountIn) + padUint256(0x40n);
  const tail = padUint256(BigInt(path.length)) + path.map(padAddress).join("");
  return (GET_AMOUNTS_OUT_SELECTOR + head + tail) as `0x${string}`;
}

/** Decodes ABI-encoded uint256[] returned by getAmountsOut. */
export function decodeGetAmountsOut(hex: unknown): bigint[] | null {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]+$/.test(hex)) return null;
  const raw = hex.slice(2);
  if (raw.length < 128 || raw.length % 64 !== 0) return null;
  const offset = Number(BigInt("0x" + raw.slice(0, 64)));
  if (offset * 2 + 64 > raw.length) return null;
  const lenPos = offset * 2;
  const len = Number(BigInt("0x" + raw.slice(lenPos, lenPos + 64)));
  if (len < 2 || len > 10 || lenPos + 64 + len * 64 > raw.length) return null;
  const amounts: bigint[] = [];
  for (let i = 0; i < len; i++) {
    const start = lenPos + 64 + i * 64;
    amounts.push(BigInt("0x" + raw.slice(start, start + 64)));
  }
  return amounts;
}

/** Uniswap V2 Router swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline). */
export function encodeSwapExactTokensForTokens(params: {
  amountIn: bigint;
  amountOutMin: bigint;
  path: readonly string[];
  to: string;
  deadline: bigint;
}): `0x${string}` {
  if (params.amountIn <= 0n) throw new Error("amountIn must be greater than zero");
  if (params.path.length < 2) throw new Error("path must have at least 2 tokens");
  if (params.deadline <= 0n) throw new Error("deadline must be positive");
  const head =
    padUint256(params.amountIn) +
    padUint256(params.amountOutMin) +
    padUint256(0xa0n) +
    padAddress(params.to) +
    padUint256(params.deadline);
  const tail = padUint256(BigInt(params.path.length)) + params.path.map(padAddress).join("");
  return (SWAP_EXACT_TOKENS_SELECTOR + head + tail) as `0x${string}`;
}

/** Formats "1 A ≈ X B" using exact BigInt arithmetic across arbitrary token decimals. */
export function formatSwapRate(
  amountIn: bigint,
  decimalsIn: number,
  symbolIn: string,
  amountOut: bigint,
  decimalsOut: number,
  symbolOut: string,
): string {
  if (amountIn <= 0n || amountOut <= 0n) return "";
  const scale = 10n ** 8n;
  const num = amountOut * 10n ** BigInt(decimalsIn) * scale;
  const den = amountIn * 10n ** BigInt(decimalsOut);
  const scaled = num / den;
  let formatted = formatCompactUnits(scaled, 6, 8);
  if (scaled === 0n || formatted.startsWith("<")) {
    const fine = (num * 10n ** 10n) / den; // 18 decimals
    formatted = fine === 0n ? "less than 0.000000000000000001" : formatUnits(fine, 18, 18);
  }
  return `1 ${symbolIn} ≈ ${formatted} ${symbolOut}`;
}

/** Activity label: "Swap X A → Y B". */
export function formatSwapActivityLabel(
  amountIn: bigint,
  decimalsIn: number,
  symbolIn: string,
  amountOut: bigint,
  decimalsOut: number,
  symbolOut: string,
): string {
  const inText = formatUnits(amountIn, decimalsIn, decimalsIn);
  const outText = formatUnits(amountOut, decimalsOut, decimalsOut);
  return `Swap ${inText} ${symbolIn} → ${outText} ${symbolOut}`;
}

export function formatExactTokenAmount(raw: bigint, decimals: number): string {
  return formatUnits(raw, decimals, decimals);
}

/** E-04: price impact from this level is shown as a warning; from PRICE_IMPACT_HIGH_BPS the user must tick a separate confirmation. */
export const PRICE_IMPACT_WARN_BPS = 300;
export const PRICE_IMPACT_HIGH_BPS = 1000;

/** The small trade used as the reference rate: one millionth of the amount, at least one raw unit. */
export const referenceAmount = (amountIn: bigint): bigint => (amountIn / 1_000_000n > 0n ? amountIn / 1_000_000n : 1n);

/**
 * E-04: how much worse this trade's rate is than the reference (tiny) trade on the same path, in basis points.
 * 0 when the trade is the same or better; null when it can't be computed.
 */
export function priceImpactBps(amountIn: bigint, amountOut: bigint, refIn: bigint, refOut: bigint): number | null {
  if (amountIn <= 0n || refIn <= 0n || refOut <= 0n || amountOut < 0n) return null;
  // rate ratio = (amountOut / amountIn) / (refOut / refIn)
  const num = amountOut * refIn, den = amountIn * refOut;
  if (num >= den) return 0;
  return Number(((den - num) * 10_000n + den - 1n) / den);
}

export const impactLabel = (bps: number): string => (bps / 100).toFixed(2) + "%";
