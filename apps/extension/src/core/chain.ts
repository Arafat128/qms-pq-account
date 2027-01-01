import type { ChainReader, CoreNetwork, Hex } from "./types";
import { cleanTokenText } from "../shared/tokens";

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

function decodeAbiString(hex: unknown): string {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]+$/.test(hex) || hex.length < 4) return "";
  const raw = hex.slice(2);
  const bytes = new Uint8Array(raw.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(raw.slice(i * 2, i * 2 + 2), 16);
  const dec = new TextDecoder("utf-8", { fatal: false });
  if (bytes.length >= 64) {
    const off = Number(BigInt("0x" + raw.slice(0, 64)));
    if (off >= 0 && off + 32 <= bytes.length) {
      const len = Number(BigInt("0x" + raw.slice(off * 2, off * 2 + 64)));
      if (len >= 0 && off + 32 + len <= bytes.length) return dec.decode(bytes.subarray(off + 32, off + 32 + len)).replace(/[\u0000-\u001f\u007f]/g, "").trim();
    }
  }
  return dec.decode(bytes).replace(/\0+$/g, "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

async function rpcBatch(url: string, calls: { method: string; params: unknown[] }[]): Promise<(unknown | null)[]> {
  if (!calls.length) return [];
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(calls.map((c, i) => ({ jsonrpc: "2.0", id: i + 1, ...c }))),
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error("RPC HTTP " + res.status);
  const body = (await res.json()) as { id?: number; result?: unknown; error?: unknown }[];
  if (!Array.isArray(body)) throw new Error("RPC batch error");
  const byId = new Map(body.map((r) => [r?.id, r?.error === undefined ? r?.result : null]));
  return calls.map((_, i) => byId.get(i + 1) ?? null);
}

/** Single batched eth_call (balanceOf) for all tracked ERC-20 tokens; returns lowercase address -> raw integer string or null. */
export async function fetchTokenBalances(rpcUrl: string, account: string, tokens: readonly string[]): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  if (!tokens.length) return out;
  const data = "0x70a08231" + "0".repeat(24) + account.slice(2).toLowerCase();
  const calls = tokens.map((t) => ({ method: "eth_call", params: [{ to: t, data }, "latest"] }));
  let res: (unknown | null)[] = [];
  try {
    res = await rpcBatch(rpcUrl, calls);
  } catch {
    try {
      await new Promise((r) => setTimeout(r, 1000));
      res = await rpcBatch(rpcUrl, calls);
    } catch { res = []; }
  }
  tokens.forEach((t, i) => {
    const r = res[i];
    out[t.toLowerCase()] = typeof r === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(r) ? BigInt(r).toString() : null;
  });
  return out;
}

/** Reads an ERC-20 contract's symbol, decimals and name from chain in one batch. */
export async function fetchTokenMeta(rpcUrl: string, address: string): Promise<{ symbol: string; name: string; decimals: number }> {
  const [code, symHex, decHex, nameHex] = await rpcBatch(rpcUrl, [
    { method: "eth_getCode", params: [address, "latest"] },
    { method: "eth_call", params: [{ to: address, data: "0x95d89b41" }, "latest"] },
    { method: "eth_call", params: [{ to: address, data: "0x313ce567" }, "latest"] },
    { method: "eth_call", params: [{ to: address, data: "0x06fdde03" }, "latest"] },
  ]);
  if (typeof code !== "string" || code === "0x" || code === "0x0") throw new Error("No contract found at this address on QMS Testnet 2");
  const symbol = cleanTokenText(decodeAbiString(symHex)).slice(0, 16).trim();
  if (!symbol) throw new Error("Contract didn't return an ERC-20 symbol()");
  if (typeof decHex !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(decHex)) throw new Error("Contract didn't return ERC-20 decimals()");
  const decimals = Number(BigInt(decHex));
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error("Unsupported token decimals");
  const name = cleanTokenText(decodeAbiString(nameHex)).slice(0, 40).trim() || symbol;
  return { symbol, name, decimals };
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
