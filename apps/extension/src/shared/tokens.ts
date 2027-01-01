import { validateAddress } from "./validate";

export interface TokenInfo {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  custom?: boolean;
}

/** Verified QMS Testnet 2 (chain 19480) ERC-20 tokens (checked on-chain via symbol/decimals). */
export const DEFAULT_TOKENS: readonly TokenInfo[] = [
  { address: "0x9AA510295aC664A3d5A3182a3eFe959DE2B12c34", symbol: "WQMS", name: "Wrapped QMS", decimals: 18 },
  { address: "0xDd4D61DF875cc613E1372c78827a5F4C2741bf11", symbol: "USDC", name: "USD Coin", decimals: 6 },
  { address: "0x5D1386fC130143F92511bC2D18124D3E414ed429", symbol: "USDT", name: "Tether USD", decimals: 6 },
  { address: "0x43D7c8434A5290a32C8725224870ad6f85132a31", symbol: "WETH", name: "Wrapped Ether", decimals: 18 },
  { address: "0x5eBfE302200a5b22E182a5C0D10444Fe44b2A678", symbol: "WBTC", name: "Wrapped Bitcoin", decimals: 8 },
];

export const MAX_CUSTOM_TOKENS = 30;

/** Only tokens pinned in the wallet by contract address are verified. */
export const isUnverifiedToken = (address: string): boolean =>
  !DEFAULT_TOKENS.some((t) => t.address.toLowerCase() === address.toLowerCase());

/** Remove invisible formatting characters that can disguise a token's symbol or name. */
export const cleanTokenText = (s: string): string =>
  s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f\u115f\u1160\u3164\uffa0]/gu, "").trim();

export function findKnownToken(address: string, extra: readonly TokenInfo[] = []): TokenInfo | null {
  const low = address.toLowerCase();
  return extra.find((t) => t.address.toLowerCase() === low) ?? DEFAULT_TOKENS.find((t) => t.address.toLowerCase() === low) ?? null;
}

export type TokenCallKind = "approve" | "transfer" | "transferFrom" | "increaseAllowance" | "decreaseAllowance" | "setApprovalForAll";

export interface DecodedErc20Call {
  kind: TokenCallKind;
  /** approve / allowance changes: the spender. transfer: the recipient. transferFrom: the recipient. */
  target: string;
  /** transferFrom only: the holder the tokens are taken from. */
  from?: string;
  amount: bigint;
  /** approve / increaseAllowance for at least 2^255 (shown as "Unlimited"). */
  unlimited: boolean;
  /** setApprovalForAll only: true grants the operator the whole balance, false revokes it. */
  approved?: boolean;
}

const UNLIMITED_THRESHOLD = 1n << 255n;

/** Selectors that move or allow tokens: a call with one of these that does not decode cleanly is never shown as harmless. */
export const TOKEN_CALL_SELECTORS: ReadonlySet<string> = new Set(["0x095ea7b3", "0xa9059cbb", "0x23b872dd", "0x39509351", "0xa457c2d7", "0xa22cb465"]);

const cleanWordAddress = (word: string): string | null => {
  if (!/^0{24}[0-9a-fA-F]{40}$/.test(word)) return null;
  const a = validateAddress("0x" + word.slice(24));
  return a.ok ? a.address : null;
};

/**
 * E-01: decodes the token calls that move or allow funds: approve, transfer, transferFrom, increaseAllowance,
 * decreaseAllowance and setApprovalForAll. The fixed arguments must be present; trailing bytes are allowed, because
 * Solidity ignores them and the call still executes. Anything malformed returns null, and the caller must then treat
 * the call as unknown.
 */
export function decodeErc20Call(data: string): DecodedErc20Call | null {
  if (typeof data !== "string" || data.length < 10 || data.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(data)) return null;
  const sel = data.slice(0, 10).toLowerCase();
  if (!TOKEN_CALL_SELECTORS.has(sel)) return null;
  const words = sel === "0x23b872dd" ? 3 : 2;
  if (data.length < 10 + 64 * words) return null;
  const w = (i: number) => data.slice(10 + 64 * i, 10 + 64 * (i + 1));
  if (sel === "0x23b872dd") {
    const from = cleanWordAddress(w(0)), to = cleanWordAddress(w(1));
    if (!from || !to) return null;
    return { kind: "transferFrom", from, target: to, amount: BigInt("0x" + w(2)), unlimited: false };
  }
  const target = cleanWordAddress(w(0));
  if (!target) return null;
  const amount = BigInt("0x" + w(1));
  if (sel === "0xa22cb465") {
    if (amount > 1n) return null;
    return { kind: "setApprovalForAll", target, amount, unlimited: amount === 1n, approved: amount === 1n };
  }
  const kind: TokenCallKind = sel === "0x095ea7b3" ? "approve" : sel === "0xa9059cbb" ? "transfer" : sel === "0x39509351" ? "increaseAllowance" : "decreaseAllowance";
  return { kind, target, amount, unlimited: (kind === "approve" || kind === "increaseAllowance") && amount >= UNLIMITED_THRESHOLD };
}

/** True for a call that lets someone else move tokens (any allowance or operator approval that is not a revocation). */
export const isAllowanceCall = (d: DecodedErc20Call): boolean =>
  d.kind === "approve" || d.kind === "increaseAllowance" || (d.kind === "setApprovalForAll" && d.approved === true);

export const TRANSFER_SELECTOR = "0xa9059cbb";

/** Parses a token amount with up to the token's decimals (0-36). Unlike parseAmount, decimals above 18 are allowed. */
export function parseTokenAmount(input: string, decimals: number): bigint | null {
  const s = input.trim();
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
  if (!/^(0|[1-9][0-9]{0,36})(\.[0-9]{1,36})?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) return null;
  return BigInt(whole!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** ERC-20 transfer(address,uint256) calldata. */
export function encodeTransfer(to: string, amount: bigint): string {
  if (amount < 0n || amount >= 1n << 256n) throw new Error("amount out of range");
  return TRANSFER_SELECTOR + to.slice(2).toLowerCase().padStart(64, "0") + amount.toString(16).padStart(64, "0");
}
