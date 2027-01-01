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
  { address: "0x5D1386fc130143F92511bC2d18124D3e414ed429", symbol: "USDT", name: "Tether USD", decimals: 6 },
  { address: "0x43D7c8434A5290a32C8725224870ad6f85132a31", symbol: "WETH", name: "Wrapped Ether", decimals: 18 },
  { address: "0x5eBfE302200a5b22e182a5C0d10444Fe44b2A678", symbol: "WBTC", name: "Wrapped Bitcoin", decimals: 8 },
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

export interface DecodedErc20Call {
  kind: "approve" | "transfer";
  target: string;
  amount: bigint;
  unlimited: boolean;
}

const UNLIMITED_THRESHOLD = 1n << 255n;

/** Decodes standard 68-byte ERC-20 approve(address,uint256) or transfer(address,uint256) calldata. */
export function decodeErc20Call(data: string): DecodedErc20Call | null {
  if (typeof data !== "string" || data.length < 2 + 8 + 64 + 64 || data.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(data)) return null;
  const sel = data.slice(0, 10).toLowerCase();
  const kind = sel === "0x095ea7b3" ? "approve" : sel === "0xa9059cbb" ? "transfer" : null;
  if (!kind) return null;
  const word1 = data.slice(10, 74);
  if (!/^0{24}[0-9a-fA-F]{40}$/.test(word1)) return null;
  const addr = validateAddress("0x" + word1.slice(24));
  if (!addr.ok) return null;
  const amount = BigInt("0x" + data.slice(74, 138));
  return { kind, target: addr.address, amount, unlimited: kind === "approve" && amount >= UNLIMITED_THRESHOLD };
}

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
