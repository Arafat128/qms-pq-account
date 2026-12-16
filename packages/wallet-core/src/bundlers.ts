import { createWalletClient, defineChain, http, type Account, type Address, type Hex } from "viem";
import { ENTRYPOINT_V07, QMS_TESTNET_CHAIN_ID } from "./constants.ts";
import { BundlerRejection, BundlerUncertain, CoreError } from "./errors.ts";
import { JsonRpc, type BundlerClient, type GasEstimate, type GasPrice, type UserOpReceipt } from "./chain.ts";
import { handleOpsCalldata, type UserOperationV07 } from "./userop.ts";

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** The bundler already holds this exact op, so sending it again is not a failure. */
export const alreadyKnown = (e: unknown) => e instanceof Error && /already known|already in (the )?mempool/i.test(e.message);

/**
 * R5: several bundlers behind one BundlerClient. Reads (price, estimate, receipt) use the first bundler that answers.
 * send() hands the SAME signed op to the next bundler whenever one fails or refuses: a signed op can land only once
 * (its nonce is single-use), so offering it to more bundlers never pays twice and never needs a new signature.
 * It fails as a definite rejection only when every bundler definitely refused it.
 */
export class FailoverBundler implements BundlerClient {
  readonly clients: readonly BundlerClient[];
  constructor(clients: BundlerClient[]) {
    if (!clients.length) throw new CoreError("INVALID_INPUT", "at least one bundler is required");
    this.clients = [...clients];
  }

  get size() { return this.clients.length; }

  private async first<T>(fn: (c: BundlerClient) => Promise<T>): Promise<T> {
    let err: unknown;
    for (const c of this.clients) { try { return await fn(c); } catch (e) { err ??= e; } }
    throw err;
  }

  supportedEntryPoints(): Promise<Address[]> { return this.first((c) => c.supportedEntryPoints()); }
  gasPrice(): Promise<GasPrice> { return this.first((c) => c.gasPrice()); }
  estimate(op: UserOperationV07): Promise<GasEstimate> { return this.first((c) => c.estimate(op)); }

  /** The lowest quote of the bundlers that answer, so one bundler quoting high cannot force a resend to be re-signed. */
  async lowestGasPrice(): Promise<GasPrice> {
    const got = (await Promise.all(this.clients.map((c) => c.gasPrice().catch(() => null)))).filter((p): p is GasPrice => !!p);
    if (!got.length) return this.gasPrice();
    return got.reduce((a, b) => (b.maxFeePerGas < a.maxFeePerGas || (b.maxFeePerGas === a.maxFeePerGas && b.maxPriorityFeePerGas < a.maxPriorityFeePerGas) ? b : a));
  }

  /** send to bundler i only (censorship resend to a specific bundler). */
  sendTo(i: number, op: UserOperationV07): Promise<Hex> {
    const c = this.clients[i];
    if (!c) throw new CoreError("INVALID_INPUT", "no bundler " + i);
    return c.send(op);
  }

  async send(op: UserOperationV07): Promise<Hex> {
    return (await this.sendFrom(0, op)).hash;
  }

  /** Offers the op to the bundlers from index start on (wrapping round), returning the first that accepted it. */
  async sendFrom(start: number, op: UserOperationV07): Promise<{ hash: Hex; index: number }> {
    const rejected: string[] = [], uncertain: string[] = [];
    let known: number | null = null;
    for (let k = 0; k < this.clients.length; k++) {
      const i = (start + k) % this.clients.length;
      try { return { hash: await this.clients[i].send(op), index: i }; } catch (e) {
        if (alreadyKnown(e)) { known ??= i; continue; }
        const definite = e instanceof BundlerRejection || (e instanceof Error && !(e instanceof BundlerUncertain) && /\bAA[1-9][0-9]\b/.test(e.message));
        (definite ? rejected : uncertain).push("bundler " + (i + 1) + ": " + msg(e));
      }
    }
    if (known !== null) throw new CoreError("BUNDLER", "already known: bundler " + (known + 1) + " already holds this UserOp");
    if (!uncertain.length) throw new BundlerRejection("every bundler refused the UserOp: " + rejected.join("; "));
    throw new BundlerUncertain("no bundler confirmed the UserOp (" + [...uncertain, ...rejected].join("; ") + "); the UserOp was already signed and may still land; check its status before retrying");
  }

  async receipt(userOpHash: Hex): Promise<UserOpReceipt | null> {
    let err: unknown, answered = false;
    for (const c of this.clients) {
      try { const r = await c.receipt(userOpHash); answered = true; if (r) return r; } catch (e) { err ??= e; }
    }
    if (!answered) throw err;
    return null;
  }
}

/** R5: puts an already signed UserOp on chain without a bundler, by calling EntryPoint.handleOps itself. */
export interface SelfBundler {
  /** The EOA that pays the transaction gas (and receives the op's gas refund as beneficiary). */
  readonly address: Address;
  /** Sends handleOps([op]) and waits for the transaction; throws BundlerRejection when the EntryPoint would refuse it. */
  submit(op: UserOperationV07): Promise<{ txHash: Hex; blockNumber: bigint; success: boolean }>;
}

export interface EoaSelfBundlerOptions {
  rpcUrl: string;
  /** A funded EOA the owner chose (viem Account, e.g. privateKeyToAccount). wallet-core never stores its key. */
  account: Account;
  entryPoint?: Address;
  /** Upper bound on the transaction gas limit. Default 8 000 000. */
  maxGas?: bigint;
  /**
   * R5 review: upper bound on the transaction's gas price (wei). The price used is never above the op's own
   * maxFeePerGas either, so the op's refund to the EOA (beneficiary) covers it. Default: the op's maxFeePerGas.
   */
  maxGasPriceWei?: bigint;
  fetch?: (input: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<any>;
  receiptTimeoutMs?: number;
  receiptPollMs?: number;
}

/**
 * R5: self-bundle fallback. Simulates handleOps([op], eoa) first (nothing is sent if the EntryPoint would revert), then
 * sends it as a normal transaction from the owner's EOA. Testnet only (chain 19480). The op is used byte for byte, so no
 * new leaf is ever signed; the EOA pays the transaction fee and is refunded by the op's own prefund as beneficiary.
 */
export class EoaSelfBundler implements SelfBundler {
  readonly address: Address;
  private readonly o: EoaSelfBundlerOptions;
  private readonly rpc: JsonRpc;
  constructor(o: EoaSelfBundlerOptions) {
    if (!o?.account?.address || !o.rpcUrl) throw new CoreError("INVALID_INPUT", "self-bundle needs an RPC URL and a funded EOA");
    this.o = o;
    this.address = o.account.address;
    this.rpc = new JsonRpc(o.rpcUrl, o.fetch, "CHAIN");
  }

  async submit(op: UserOperationV07): Promise<{ txHash: Hex; blockNumber: bigint; success: boolean }> {
    const ep = this.o.entryPoint ?? ENTRYPOINT_V07;
    const id = Number(BigInt(await this.rpc.call<Hex>("eth_chainId", [])));
    if (id !== QMS_TESTNET_CHAIN_ID) throw new CoreError("CHAIN", "self-bundle refused: RPC is on chain " + id + ", expected 19480");
    const data = handleOpsCalldata(op, this.address);
    const est = await this.rpc.callOrError<Hex>("eth_estimateGas", [{ from: this.address, to: ep, data }, "latest"]);
    if ("error" in est) throw new BundlerRejection("self-bundle simulation failed, nothing was sent: " + est.error.message + (typeof est.error.data === "string" ? " " + est.error.data.slice(0, 200) : ""));
    const maxGas = this.o.maxGas ?? 8_000_000n;
    const gas = (BigInt(est.result) * 12n) / 10n;
    if (gas > maxGas) throw new BundlerRejection("self-bundle needs " + gas + " gas, above the " + maxGas + " cap; nothing was sent");
    const price = BigInt(await this.rpc.call<Hex>("eth_gasPrice", []));
    const cap = this.o.maxGasPriceWei !== undefined && this.o.maxGasPriceWei < op.maxFeePerGas ? this.o.maxGasPriceWei : op.maxFeePerGas;
    if (price <= 0n || price > cap) throw new BundlerRejection("self-bundle refused: the network gas price " + price + " wei is above the cap " + cap + " wei (the op's own maxFeePerGas or the configured limit); nothing was sent");
    const chain = defineChain({ id, name: "QMS Testnet 2", nativeCurrency: { name: "QMS", symbol: "QMS", decimals: 18 }, rpcUrls: { default: { http: [this.o.rpcUrl] } } });
    const wallet = createWalletClient({ account: this.o.account, chain, transport: http(this.o.rpcUrl) });
    const txHash = await wallet.sendTransaction({ account: this.o.account, chain, to: ep, data, gas, gasPrice: price });
    const deadline = Date.now() + (this.o.receiptTimeoutMs ?? 180_000);
    while (Date.now() < deadline) {
      const r = await this.rpc.call<{ status?: Hex; blockNumber?: Hex } | null>("eth_getTransactionReceipt", [txHash]).catch(() => null);
      if (r && r.blockNumber) return { txHash, blockNumber: BigInt(r.blockNumber), success: r.status === "0x1" };
      await new Promise((res) => setTimeout(res, this.o.receiptPollMs ?? 2_000));
    }
    throw new BundlerUncertain("self-bundle transaction " + txHash + " was sent but no receipt arrived in time; it may still land");
  }
}
