import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient, defineChain, encodeFunctionData, formatEther, getAddress, http, isAddress, parseEther, toHex,
  type Abi, type Address, type Hex, type PublicClient,
} from "viem";
import { LmsKeystore } from "./keystore.ts";

export const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const ENTRYPOINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032" as Address;
export const EXPLORER = "https://testnet.qmsscan.io";
export const VERIFICATION_GAS_LIMIT = 300_000n;
export const MAX_TRANSFER = parseEther("0.01");

export const ACCOUNT_ABI = [
  { type: "function", name: "execute", stateMutability: "nonpayable", inputs: [{ name: "dest", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" }], outputs: [] },
  { type: "function", name: "nonceForLeaf", stateMutability: "view", inputs: [{ name: "q", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "keyEpoch", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
  { type: "function", name: "lmsRoot", stateMutability: "view", inputs: [], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "lmsI", stateMutability: "view", inputs: [], outputs: [{ type: "bytes16" }] },
  { type: "function", name: "rotateKey", stateMutability: "nonpayable", inputs: [{ name: "I", type: "bytes16" }, { name: "root", type: "bytes32" }], outputs: [] },
] as const satisfies Abi;

const EP_ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
  {
    type: "function", name: "getUserOpHash", stateMutability: "view", outputs: [{ type: "bytes32" }],
    inputs: [{
      name: "userOp", type: "tuple", components: [
        { name: "sender", type: "address" }, { name: "nonce", type: "uint256" }, { name: "initCode", type: "bytes" },
        { name: "callData", type: "bytes" }, { name: "accountGasLimits", type: "bytes32" }, { name: "preVerificationGas", type: "uint256" },
        { name: "gasFees", type: "bytes32" }, { name: "paymasterAndData", type: "bytes" }, { name: "signature", type: "bytes" },
      ],
    }],
  },
] as const satisfies Abi;

export const KEYS_DIR = join(ROOT_DIR, "signer", "keys");

/** The live key directory: keys/ACTIVE names it after a rotation, otherwise the original testnet key. */
export function activeKeyDir(): string {
  const pointer = join(KEYS_DIR, "ACTIVE");
  return join(KEYS_DIR, existsSync(pointer) ? readFileSync(pointer, "utf8").trim() : "qms-testnet");
}

export interface Config { rpcUrl: string; bundlerUrl: string; chainId: number; deployment: string; keyDir: string }

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    rpcUrl: env.QMS_RPC_URL ?? "https://rpc.testnet.qms.finance",
    bundlerUrl: env.BUNDLER_URL ?? "http://127.0.0.1:4337",
    chainId: Number(env.QMS_CHAIN_ID ?? 19480),
    deployment: env.DEPLOYMENT_FILE ?? join(ROOT_DIR, "deployments", "qms-testnet.json"),
    keyDir: env.LMS_KEY_DIR ?? activeKeyDir(),
  };
}

export interface OpRecord {
  label: string; via: "bundler" | "self-bundled"; leaf: number; userOpHash: Hex; tx: Hex; block?: number;
  receiptGasUsed?: number; userOpActualGasUsed: number; actualGasCostWei: string; success: boolean; at?: string; deployedAccount?: boolean;
}

type Unpacked = {
  sender: Address; nonce: Hex; callData: Hex; callGasLimit: Hex; verificationGasLimit: Hex; preVerificationGas: Hex;
  maxFeePerGas: Hex; maxPriorityFeePerGas: Hex; signature: Hex;
};

async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await res.json() as { result?: T; error?: { message: string; data?: unknown } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

const pack = (hi: bigint, lo: bigint) => toHex((hi << 128n) | lo, { size: 32 });

/** Dummy signature with the real length and type codes, so bundler gas estimation sees the true calldata size. */
function dummySignature(q: number): Hex {
  const b = Buffer.alloc(2508, 0x5a);
  b.writeUInt32BE(q, 0); b.writeUInt32BE(3, 4); b.writeUInt32BE(6, 2184);
  return toHex(b);
}

/** Marks an error raised when a UserOp may already have been accepted by the bundler (submitted or outcome unknown). */
export function markMaybeSubmitted(e: unknown): void {
  if (e && typeof e === "object") { try { (e as { maybeSubmitted?: boolean }).maybeSubmitted = true; } catch { /* frozen */ } }
}
export function isMaybeSubmitted(e: unknown): boolean {
  return !!e && typeof e === "object" && (e as { maybeSubmitted?: boolean }).maybeSubmitted === true;
}

export class PQWallet {
  readonly cfg: Config;
  readonly client: PublicClient;
  readonly ks: LmsKeystore;
  readonly account: Address;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(cfg: Config = loadConfig()) {
    this.cfg = cfg;
    const chain = defineChain({ id: cfg.chainId, name: "QMS Testnet", nativeCurrency: { name: "QMS", symbol: "QMS", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } });
    this.client = createPublicClient({ chain, transport: http(cfg.rpcUrl) });
    this.ks = LmsKeystore.open(cfg.keyDir);
    if (this.ks.testOnly) throw new Error("refusing to use a test-only key");
    this.account = getAddress(this.deployment().contracts.PQAccount.address);
  }

  deployment(): any { return JSON.parse(readFileSync(this.cfg.deployment, "utf8")); }

  history(): OpRecord[] {
    const d = this.deployment();
    const self: OpRecord[] = (d.userOps ?? []).map((o: any) => ({ ...o, via: "self-bundled", success: true }));
    return [...self, ...(d.bundlerOps ?? [])];
  }

  private record(op: OpRecord): void {
    const d = this.deployment();
    d.bundlerOps = [...(d.bundlerOps ?? []), op];
    writeFileSync(this.cfg.deployment, JSON.stringify(d, null, 2) + "\n");
  }

  async status() {
    const [balance, deposit, keyEpoch, onchainRoot, bundlerOk] = await Promise.all([
      this.client.getBalance({ address: this.account }),
      this.client.readContract({ address: ENTRYPOINT, abi: EP_ABI, functionName: "balanceOf", args: [this.account] }),
      this.client.readContract({ address: this.account, abi: ACCOUNT_ABI, functionName: "keyEpoch" }),
      this.client.readContract({ address: this.account, abi: ACCOUNT_ABI, functionName: "lmsRoot" }),
      rpc<Address[]>(this.cfg.bundlerUrl, "eth_supportedEntryPoints", []).then((e) => e.map((x) => x.toLowerCase()).includes(ENTRYPOINT.toLowerCase())).catch(() => false),
    ]);
    const s = this.ks.status();
    return {
      account: this.account, chainId: this.cfg.chainId, explorer: EXPLORER,
      balance: formatEther(balance), deposit: formatEther(deposit as bigint), keyEpoch: Number(keyEpoch),
      keyMatchesChain: (onchainRoot as Hex).toLowerCase() === toHex(this.ks.publicKey.root).toLowerCase(),
      leaves: { used: s.next, capacity: s.capacity }, bundlerOnline: bundlerOk, history: this.history(),
    };
  }

  /** Serialized so two requests never race for leaves or nonces. */
  send(req: { kind: "noop" } | { kind: "transfer"; to: string; amount: string }, label?: string): Promise<OpRecord> {
    const run = this.queue.then(() => this.sendNow(req, label));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async sendNow(req: { kind: "noop" } | { kind: "transfer"; to: string; amount: string }, label?: string): Promise<OpRecord> {
    let to: Address, value: bigint;
    if (req.kind === "transfer") {
      if (!isAddress(req.to)) throw new Error("invalid recipient address");
      if (!/^\d+(\.\d{1,18})?$/.test(req.amount)) throw new Error("invalid amount");
      value = parseEther(req.amount);
      if (value <= 0n || value > MAX_TRANSFER) throw new Error(`amount must be between 0 and ${formatEther(MAX_TRANSFER)} QMS`);
      to = getAddress(req.to);
    } else { to = this.account; value = 0n; }
    return this.callNow(to, value, "0x", label ?? (req.kind === "transfer" ? `transfer ${formatEther(value)} QMS` : "no-op call"));
  }

  /** Any account call (e.g. rotateKey on itself), signed with the current key and sent through the bundler. */
  call(to: Address, value: bigint, data: Hex, label: string): Promise<OpRecord> {
    const run = this.queue.then(() => this.callNow(to, value, data, label));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async callNow(to: Address, value: bigint, data: Hex, label: string): Promise<OpRecord> {
    const callData = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: [to, value, data] });

    const q = this.ks.reserve();
    const nonce = await this.client.readContract({ address: this.account, abi: ACCOUNT_ABI, functionName: "nonceForLeaf", args: [BigInt(q)] });
    const price = await rpc<{ standard: { maxFeePerGas: Hex; maxPriorityFeePerGas: Hex } }>(this.cfg.bundlerUrl, "pimlico_getUserOperationGasPrice", []);
    const op: Unpacked = {
      sender: this.account, nonce: toHex(nonce), callData,
      callGasLimit: toHex(100_000n), verificationGasLimit: toHex(VERIFICATION_GAS_LIMIT), preVerificationGas: toHex(100_000n),
      maxFeePerGas: price.standard.maxFeePerGas, maxPriorityFeePerGas: price.standard.maxPriorityFeePerGas, signature: dummySignature(q),
    };
    const est = await rpc<{ callGasLimit: Hex; preVerificationGas: Hex }>(this.cfg.bundlerUrl, "eth_estimateUserOperationGas", [op, ENTRYPOINT]);
    op.callGasLimit = toHex((BigInt(est.callGasLimit) * 12n) / 10n);
    op.preVerificationGas = toHex((BigInt(est.preVerificationGas) * 11n) / 10n);

    const packed = {
      sender: op.sender, nonce: BigInt(op.nonce), initCode: "0x" as Hex, callData: op.callData,
      accountGasLimits: pack(BigInt(op.verificationGasLimit), BigInt(op.callGasLimit)), preVerificationGas: BigInt(op.preVerificationGas),
      gasFees: pack(BigInt(op.maxPriorityFeePerGas), BigInt(op.maxFeePerGas)), paymasterAndData: "0x" as Hex, signature: "0x" as Hex,
    };
    const userOpHash = await this.client.readContract({ address: ENTRYPOINT, abi: EP_ABI, functionName: "getUserOpHash", args: [packed] });
    op.signature = toHex(this.ks.sign(q, Buffer.from(userOpHash.slice(2), "hex"), 256));

    let sentHash: Hex;
    try { sentHash = await rpc<Hex>(this.cfg.bundlerUrl, "eth_sendUserOperation", [op, ENTRYPOINT]); }
    catch (e) {
      // The bundler answered with a JSON-RPC error, so it rejected the op: not submitted.
      // Any other failure (connection dropped, unreadable response) leaves the outcome unknown: the op may be in the mempool.
      const code = (e as { cause?: { code?: string } })?.cause?.code;
      const neverConnected = code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN";
      const rejected = e instanceof Error && e.message.startsWith("eth_sendUserOperation: ");
      if (!neverConnected && !rejected) markMaybeSubmitted(e);
      throw e;
    }
    // From here on the bundler has accepted the op, so every later failure happens after submission.
    try {
      return await this.confirmNow(to, value, q, userOpHash, sentHash, label);
    } catch (e) { markMaybeSubmitted(e); throw e; }
  }

  private async confirmNow(to: Address, value: bigint, q: number, userOpHash: Hex, sentHash: Hex, label: string): Promise<OpRecord> {
    if (typeof sentHash !== "string" || sentHash.toLowerCase() !== userOpHash.toLowerCase()) throw new Error("bundler returned an unexpected userOpHash");

    const deadline = Date.now() + 180_000;
    let rcpt: any = null;
    while (!rcpt && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      rcpt = await rpc<any>(this.cfg.bundlerUrl, "eth_getUserOperationReceipt", [userOpHash]).catch(() => null);
    }
    if (!rcpt) throw new Error(`no receipt yet for ${userOpHash}; it may still be pending`);
    const rec: OpRecord = {
      label, via: "bundler", leaf: q,
      userOpHash, tx: rcpt.receipt.transactionHash, block: Number(rcpt.receipt.blockNumber), receiptGasUsed: Number(rcpt.receipt.gasUsed),
      userOpActualGasUsed: Number(rcpt.actualGasUsed), actualGasCostWei: BigInt(rcpt.actualGasCost).toString(), success: !!rcpt.success,
      at: new Date().toISOString(),
    };
    this.record(rec);
    return rec;
  }
}

