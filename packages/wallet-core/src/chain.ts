import { decodeFunctionResult, encodeFunctionData, getAddress, isHex, type Address, type Hex } from "viem";
import { ENTRYPOINT_V07, PQ_ACCOUNT_FACTORY } from "./constants.ts";
import { WalletError } from "./errors.ts";
import { ACCOUNT_ABI, ENTRYPOINT_ABI, FACTORY_ABI, nonceKey, toRpcUserOp, type PackedUserOperation, type UserOperationV07 } from "./userop.ts";

export interface PendingRotation { I: Hex; root: Hex; executeAfter: number }

export interface AccountChainState {
  deployed: boolean; epoch: bigint; root: Hex | null; I: Hex | null;
  /** On-chain leaves of the current key consumed (PQAccountV2.leavesUsed). */
  leavesUsed: number;
  pending: PendingRotation | null;
  /** null while undeployed (the contract default 0.01 QMS applies). */
  gasCostCapWei: bigint | null;
}

/** Read-only view of the chain. Everything the wallet trusts it for is cross-checked or only ever moves leaves forward. */
export interface ChainReader {
  chainId(): Promise<number>;
  accountState(account: Address): Promise<AccountChainState>;
  /** true = the leaf's nonce key has sequence > 0 on the EntryPoint, i.e. a UserOp with that leaf was included. */
  leafUsage(account: Address, epoch: bigint, leaves: number[]): Promise<boolean[]>;
  entryPointUserOpHash(op: PackedUserOperation): Promise<Hex>;
  factoryAddress(I: Hex, root: Hex, dailyLimit: bigint, salt: bigint): Promise<Address>;
  /** Timestamp of the latest block (seconds), to know when a proposed rotation may be finalized. */
  latestTimestamp(): Promise<number>;
  /** Native QMS the account may still send today to this target (Infinity-like max when allowlisted). */
  spendRoom(account: Address, to: Address): Promise<{ remainingToday: bigint; allowlisted: boolean }>;
  /** Current daily limit for native QMS and what is left of it today (deployed accounts only). */
  spendInfo(account: Address): Promise<{ dailyLimit: bigint; remainingToday: bigint }>;
}

export interface GasPrice { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
export interface GasEstimate { callGasLimit: bigint; verificationGasLimit: bigint; preVerificationGas: bigint }
export interface UserOpReceipt {
  userOpHash: Hex; success: boolean; actualGasUsed: bigint; actualGasCost: bigint; txHash: Hex; blockNumber: bigint; reason?: string;
}

export interface BundlerClient {
  supportedEntryPoints(): Promise<Address[]>;
  gasPrice(): Promise<GasPrice>;
  estimate(op: UserOperationV07): Promise<GasEstimate>;
  send(op: UserOperationV07): Promise<Hex>;
  receipt(userOpHash: Hex): Promise<UserOpReceipt | null>;
}

type FetchFn = (input: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class JsonRpc {
  private id = 0;
  readonly url: string;
  private readonly fetchFn: FetchFn;
  private readonly kind: "CHAIN" | "BUNDLER";
  constructor(url: string, fetchFn?: FetchFn, kind: "CHAIN" | "BUNDLER" = "CHAIN") {
    this.url = url;
    this.fetchFn = fetchFn ?? ((i, init) => (globalThis.fetch as unknown as FetchFn)(i, init));
    this.kind = kind;
  }

  async call<T>(method: string, params: unknown[]): Promise<T> {
    const res = await this.fetchFn(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }) });
    const j = (await res.json()) as { result?: T; error?: { message?: string } };
    if (j?.error) throw new WalletError(this.kind, method + ": " + String(j.error.message ?? "error"));
    if (!res.ok) throw new WalletError(this.kind, method + ": HTTP " + res.status);
    return j.result as T;
  }

  /** JSON-RPC batch, falling back to individual calls (8 at a time) when the endpoint does not batch. */
  async batch<T>(calls: { method: string; params: unknown[] }[]): Promise<T[]> {
    const out: T[] = [];
    for (let i = 0; i < calls.length; i += 50) {
      const chunk = calls.slice(i, i + 50);
      let results: T[] | null = null;
      try {
        const base = this.id;
        this.id += chunk.length;
        const res = await this.fetchFn(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(chunk.map((c, k) => ({ jsonrpc: "2.0", id: base + k + 1, ...c }))) });
        const j = (await res.json()) as { id: number; result?: T; error?: unknown }[];
        if (res.ok && Array.isArray(j) && j.length === chunk.length && j.every((r) => r && r.error === undefined && r.result !== undefined)) {
          const byId = new Map(j.map((r) => [r.id, r.result as T]));
          if (chunk.every((_, k) => byId.has(base + k + 1))) results = chunk.map((_, k) => byId.get(base + k + 1)!);
        }
      } catch { results = null; }
      if (!results) {
        results = [];
        for (let k = 0; k < chunk.length; k += 8) results.push(...await Promise.all(chunk.slice(k, k + 8).map((c) => this.call<T>(c.method, c.params))));
      }
      out.push(...results);
    }
    return out;
  }
}

const big = (h: unknown, what: string): bigint => {
  if (typeof h !== "string" || !isHex(h)) throw new WalletError("BUNDLER", "bad " + what + " from bundler");
  return BigInt(h);
};

export class RpcChainReader implements ChainReader {
  private readonly rpc: JsonRpc;
  private readonly entryPoint: Address;
  private readonly factory: Address;
  constructor(url: string, fetchFn?: FetchFn, entryPoint: Address = ENTRYPOINT_V07, factory: Address = PQ_ACCOUNT_FACTORY) {
    this.rpc = new JsonRpc(url, fetchFn, "CHAIN");
    this.entryPoint = entryPoint;
    this.factory = factory;
  }

  async chainId(): Promise<number> { return Number(BigInt(await this.rpc.call<Hex>("eth_chainId", []))); }

  private ethCall(to: Address, data: Hex) { return { method: "eth_call", params: [{ to, data }, "latest"] }; }

  async accountState(account: Address): Promise<AccountChainState> {
    const code = await this.rpc.call<Hex>("eth_getCode", [account, "latest"]);
    if (!code || code === "0x") return { deployed: false, epoch: 0n, root: null, I: null, leavesUsed: 0, pending: null, gasCostCapWei: null };
    const fns = ["keyEpoch", "lmsRoot", "lmsI", "leavesUsed", "pendingKeyRotation", "gasCostCapGwei"] as const;
    const [e, r, i, u, p, g] = await this.rpc.batch<Hex>(fns.map((fn) => this.ethCall(account, encodeFunctionData({ abi: ACCOUNT_ABI, functionName: fn }))));
    const dec = (fn: (typeof fns)[number], data: Hex) => decodeFunctionResult({ abi: ACCOUNT_ABI, functionName: fn, data }) as any;
    const [pI, pRoot, pAfter] = dec("pendingKeyRotation", p) as [Hex, Hex, number];
    return {
      deployed: true,
      epoch: dec("keyEpoch", e) as bigint,
      root: (dec("lmsRoot", r) as Hex).toLowerCase() as Hex,
      I: (dec("lmsI", i) as Hex).toLowerCase() as Hex,
      leavesUsed: Number(dec("leavesUsed", u)),
      pending: Number(pAfter) === 0 ? null : { I: pI.toLowerCase() as Hex, root: pRoot.toLowerCase() as Hex, executeAfter: Number(pAfter) },
      gasCostCapWei: BigInt(dec("gasCostCapGwei", g)) * 1_000_000_000n,
    };
  }

  async leafUsage(account: Address, epoch: bigint, leaves: number[]): Promise<boolean[]> {
    const res = await this.rpc.batch<Hex>(leaves.map((q) => this.ethCall(this.entryPoint,
      encodeFunctionData({ abi: ENTRYPOINT_ABI, functionName: "getNonce", args: [account, nonceKey(epoch, q)] }))));
    return res.map((h, k) => {
      const n = decodeFunctionResult({ abi: ENTRYPOINT_ABI, functionName: "getNonce", data: h }) as bigint;
      if (n >> 64n !== nonceKey(epoch, leaves[k])) throw new WalletError("CHAIN", "EntryPoint.getNonce returned a nonce for a different key");
      return (n & ((1n << 64n) - 1n)) > 0n;
    });
  }

  async entryPointUserOpHash(op: PackedUserOperation): Promise<Hex> {
    const h = await this.rpc.call<Hex>("eth_call", [{ to: this.entryPoint, data: encodeFunctionData({ abi: ENTRYPOINT_ABI, functionName: "getUserOpHash", args: [op] }) }, "latest"]);
    return (decodeFunctionResult({ abi: ENTRYPOINT_ABI, functionName: "getUserOpHash", data: h }) as Hex).toLowerCase() as Hex;
  }

  async factoryAddress(I: Hex, root: Hex, dailyLimit: bigint, salt: bigint): Promise<Address> {
    const h = await this.rpc.call<Hex>("eth_call", [{ to: this.factory, data: encodeFunctionData({ abi: FACTORY_ABI, functionName: "getAddress", args: [I, root, dailyLimit, salt] }) }, "latest"]);
    return getAddress(decodeFunctionResult({ abi: FACTORY_ABI, functionName: "getAddress", data: h }) as Address);
  }

  async latestTimestamp(): Promise<number> {
    const b = await this.rpc.call<{ timestamp: Hex }>("eth_getBlockByNumber", ["latest", false]);
    return Number(BigInt(b.timestamp));
  }

  async spendRoom(account: Address, to: Address): Promise<{ remainingToday: bigint; allowlisted: boolean }> {
    const [r, a] = await this.rpc.batch<Hex>([
      this.ethCall(account, encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "remainingToday" })),
      this.ethCall(account, encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "isAllowlisted", args: [to] })),
    ]);
    return {
      remainingToday: decodeFunctionResult({ abi: ACCOUNT_ABI, functionName: "remainingToday", data: r }) as bigint,
      allowlisted: decodeFunctionResult({ abi: ACCOUNT_ABI, functionName: "isAllowlisted", data: a }) as boolean,
    };
  }

  async spendInfo(account: Address): Promise<{ dailyLimit: bigint; remainingToday: bigint }> {
    const [l, r] = await this.rpc.batch<Hex>([
      this.ethCall(account, encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "dailyLimit" })),
      this.ethCall(account, encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "remainingToday" })),
    ]);
    return {
      dailyLimit: decodeFunctionResult({ abi: ACCOUNT_ABI, functionName: "dailyLimit", data: l }) as bigint,
      remainingToday: decodeFunctionResult({ abi: ACCOUNT_ABI, functionName: "remainingToday", data: r }) as bigint,
    };
  }
}

export class RpcBundlerClient implements BundlerClient {
  private readonly rpc: JsonRpc;
  private readonly entryPoint: Address;
  constructor(url: string, fetchFn?: FetchFn, entryPoint: Address = ENTRYPOINT_V07) {
    this.rpc = new JsonRpc(url, fetchFn, "BUNDLER");
    this.entryPoint = entryPoint;
  }

  async supportedEntryPoints(): Promise<Address[]> { return (await this.rpc.call<Address[]>("eth_supportedEntryPoints", [])).map((a) => getAddress(a)); }

  async gasPrice(): Promise<GasPrice> {
    const p = await this.rpc.call<{ standard?: { maxFeePerGas: Hex; maxPriorityFeePerGas: Hex } }>("pimlico_getUserOperationGasPrice", []);
    if (!p?.standard) throw new WalletError("BUNDLER", "bundler returned no gas price");
    return { maxFeePerGas: big(p.standard.maxFeePerGas, "maxFeePerGas"), maxPriorityFeePerGas: big(p.standard.maxPriorityFeePerGas, "maxPriorityFeePerGas") };
  }

  async estimate(op: UserOperationV07): Promise<GasEstimate> {
    const e = await this.rpc.call<Record<string, Hex>>("eth_estimateUserOperationGas", [toRpcUserOp(op), this.entryPoint]);
    return { callGasLimit: big(e?.callGasLimit, "callGasLimit"), verificationGasLimit: big(e?.verificationGasLimit, "verificationGasLimit"), preVerificationGas: big(e?.preVerificationGas, "preVerificationGas") };
  }

  async send(op: UserOperationV07): Promise<Hex> {
    return (await this.rpc.call<Hex>("eth_sendUserOperation", [toRpcUserOp(op), this.entryPoint])).toLowerCase() as Hex;
  }

  async receipt(userOpHash: Hex): Promise<UserOpReceipt | null> {
    const r = await this.rpc.call<any>("eth_getUserOperationReceipt", [userOpHash]);
    if (!r) return null;
    return {
      userOpHash: String(r.userOpHash).toLowerCase() as Hex, success: r.success === true,
      actualGasUsed: big(r.actualGasUsed, "actualGasUsed"), actualGasCost: big(r.actualGasCost, "actualGasCost"),
      txHash: r.receipt?.transactionHash, blockNumber: big(r.receipt?.blockNumber, "blockNumber"), reason: r.reason || undefined,
    };
  }
}
