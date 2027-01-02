import type { Address, Hex } from "viem";

export const MIGRATION_GAS_RESERVE_WEI = 20_000_000_000_000_000n; // 0.02 QMS left on the old account for remaining signed moves
/** Native QMS sent to the undeployed v2.4 address so that account can pay for its own deploy UserOp. */
export const MIGRATION_DEPLOY_SEED_WEI = 20_000_000_000_000_000n;

export const BUILTIN_TOKENS: readonly { address: Address; symbol: string; decimals: number }[] = [
  { address: "0x9AA510295aC664A3d5A3182a3eFe959DE2B12c34", symbol: "WQMS", decimals: 18 },
  { address: "0xDd4D61DF875cc613E1372c78827a5F4C2741bf11", symbol: "USDC", decimals: 6 },
  { address: "0x5D1386fC130143F92511bC2D18124D3E414ed429", symbol: "USDT", decimals: 6 },
  { address: "0x43D7c8434A5290a32C8725224870ad6f85132a31", symbol: "WETH", decimals: 18 },
  { address: "0x5eBfE302200a5b22E182a5C0D10444Fe44b2A678", symbol: "WBTC", decimals: 8 },
];

export interface MigrationAsset {
  id: string;
  kind: "seed" | "deploy" | "token" | "native";
  symbol: string;
  token?: Address;
  amountWei: string;
  done: boolean;
  seedShortfall?: { requiredWei: string; seedWei: string; reserveWei: string };
}

export interface MigrationRecord {
  fromId: string;
  toId: string;
  status: "created" | "partial" | "failed" | "done";
  completed: string[];
  lastError: string | null;
  startedAt: string;
}

export function encodeErc20Transfer(to: Address, amount: bigint): Hex {
  return ("0xa9059cbb" + to.slice(2).toLowerCase().padStart(64, "0") + amount.toString(16).padStart(64, "0")) as Hex;
}
