import type { ChainReader, CoreNetwork, Hex } from "./types";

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

/** R5: a bundler is accepted only when it reports chain 19480 and serves the EntryPoint v0.7 this wallet uses. */
export async function checkBundler(url: string, chainId: number, entryPoint: string): Promise<"ok" | "wrong-chain" | "no-entrypoint"> {
  if (Number(hexQuantity(await rpc(url, "eth_chainId", []))) !== chainId) return "wrong-chain";
  const eps = await rpc<unknown>(url, "eth_supportedEntryPoints", []);
  return Array.isArray(eps) && eps.some((e) => typeof e === "string" && e.toLowerCase() === entryPoint.toLowerCase()) ? "ok" : "no-entrypoint";
}
