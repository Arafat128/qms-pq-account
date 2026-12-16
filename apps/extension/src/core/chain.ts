import type { ChainReader, CoreNetwork, Hex } from "./types";
import { mockLedger } from "./mockCore";

async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const body = (await res.json()) as { result?: T; error?: unknown };
  if (body.error !== undefined || body.result === undefined) throw new Error("RPC error");
  return body.result;
}

const hexQuantity = (v: unknown): bigint => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new Error("bad quantity");
  return BigInt(v);
};

export class RpcChain implements ChainReader {
  constructor(private readonly network: () => CoreNetwork) {}
  async getBalance(address: Hex) { return hexQuantity(await rpc(this.network().rpcUrl, "eth_getBalance", [address, "latest"])); }
  async getGasPrice() { return hexQuantity(await rpc(this.network().rpcUrl, "eth_gasPrice", [])); }
  async isContract(address: Hex) {
    const code = await rpc<string>(this.network().rpcUrl, "eth_getCode", [address, "latest"]);
    return typeof code === "string" && code !== "0x" && code !== "0x0";
  }
  async getChainId() { return Number(hexQuantity(await rpc(this.network().rpcUrl, "eth_chainId", []))); }
}

export async function fetchChainId(rpcUrl: string): Promise<number> {
  return Number(hexQuantity(await rpc(rpcUrl, "eth_chainId", [])));
}

export class MockChain implements ChainReader {
  async getBalance(address: Hex) { return mockLedger.balanceOf(address); }
  async getGasPrice() { return 1_000_000_000n; }
  async isContract() { return false; }
  async getChainId() { return 19480; }
}
