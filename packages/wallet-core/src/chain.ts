import { decodeAbiParameters, decodeFunctionResult, encodeFunctionData, getAddress, isHex, type Address, type Hex } from "viem";
import { ENTRYPOINT_V07, PQ_ACCOUNT_FACTORY } from "./constants.ts";
import { BundlerRejection, BundlerUncertain, CoreError, WalletError } from "./errors.ts";
import { ACCOUNT_ABI, ENTRYPOINT_ABI, FACTORY_ABI, handleOpsCalldata, nonceKey, toRpcUserOp, type PackedUserOperation, type UserOperationV07 } from "./userop.ts";

/** executeAfter 0 means the proposal was recorded in validation but its execution never started the delay (half-pending). */
export interface PendingRotation { I: Hex; root: Hex; executeAfter: number }

export interface AccountChainState {
  deployed: boolean; epoch: bigint; root: Hex | null; I: Hex | null;
  /** On-chain leaves of the current key consumed (PQAccountV2.leavesUsed). */
  leavesUsed: number;
  pending: PendingRotation | null;
  /** null while undeployed (the contract default 0.01 QMS applies). */
  gasCostCapWei: bigint | null;
  /**
   * R5: PQAccountV2.3+ rotationGasCostCapGwei() (propose, cancel and finalize may cost up to this, above gasCostCap).
   * null or absent: undeployed, or an account without it (V2.2), or unreadable; gasCostCapWei then applies to them too.
   */
  rotationGasCostCapWei?: bigint | null;
  /** C-09: v2.4 finalizeTried(). null or absent on v2.2, which has no getter. */
  finalizeTried?: boolean | null;
}

/** Read-only view of the chain. Everything the wallet trusts it for is cross-checked or only ever moves leaves forward. */
export interface ChainReader {
  chainId(): Promise<number>;
  accountState(account: Address): Promise<AccountChainState>;
  /** true = the leaf's nonce key has sequence > 0 on the EntryPoint, i.e. a UserOp with that leaf was included. */
  leafUsage(account: Address, epoch: bigint, leaves: number[]): Promise<boolean[]>;
  entryPointUserOpHash(op: PackedUserOperation): Promise<Hex>;
  factoryAddress(I: Hex, root: Hex, dailyLimit: bigint, salt: bigint, factory?: Address): Promise<Address>;
  /** Timestamp of the latest block (seconds), to know when a proposed rotation may be finalized. */
  latestTimestamp(): Promise<number>;
  /** Native QMS the account may still send today to this target (Infinity-like max when allowlisted). */
  spendRoom(account: Address, to: Address): Promise<{ remainingToday: bigint; allowlisted: boolean }>;
  /** Current daily limit for native QMS and what is left of it today (deployed accounts only). */
  spendInfo(account: Address): Promise<{ dailyLimit: bigint; remainingToday: bigint; pendingLimit?: bigint; pendingExecuteAfter?: number }>;
  /**
   * The account's native balance and its EntryPoint deposit, separately. Required in practice: when a reader does not
   * provide it, the core refuses to sign (PREFUND_UNAVAILABLE) instead of skipping the prefund check.
   */
  accountFunds?(account: Address): Promise<AccountFunds>;
  /**
   * R4-03: every UserOp the EntryPoint included for this account (UserOperationEvent logs), so a used leaf can be
   * attributed to the exact userOpHash that landed on it. Optional: a reader without it cannot attribute by hash.
   */
  landedUserOps?(account: Address): Promise<LandedUserOp[]>;
  /**
   * Outside review: the same log scan, cross-checked against every configured fallback RPC. disagreements lists every
   * way the endpoints differ (head behind, logs missing on one side, an endpoint that could not be read). Optional.
   */
  crossCheckedLandedUserOps?(account: Address): Promise<{ logs: LandedUserOp[]; disagreements: string[]; checked: number }>;
  /** Outside review: leaf usage read on the main RPC and every fallback; a leaf is used if any endpoint says so. */
  crossCheckedLeafUsage?(account: Address, epoch: bigint, leaves: number[]): Promise<{ used: boolean[]; disagreements: string[]; checked: number }>;
  /**
   * E-03: for each leaf, the userOpHash (lower-case) of the UserOperationEvent that used it on the EntryPoint, or null
   * when no such event was found. A reader that cannot answer returns nothing, and the wallet then does not act on
   * the usage claim. Optional.
   */
  leafUseEvidence?(account: Address, epoch: bigint, leaves: number[]): Promise<(Hex | null)[]>;
  /**
   * C-03: accountState read on the main RPC and on every fallback. states lists the answers that could be read (the
   * main RPC first); disagreements names every fallback that could not be read or answered differently. Optional.
   */
  crossCheckedAccountState?(account: Address): Promise<{ states: AccountChainState[]; disagreements: string[]; checked: number }>;
  /**
   * R5: the latest block number. Optional: without it the core times censorship checks by receiptPollMs rounds.
   */
  blockNumber?(): Promise<bigint>;
  /** R5: how many UserOps (any sender) the EntryPoint included from fromBlock on; tells censorship from a stalled chain. */
  userOpsLandedSince?(fromBlock: bigint): Promise<number>;
  /**
   * R5: eth_call of EntryPoint.handleOps([op]) against the latest state, signature included. ok: the chain would accept
   * the op now (so a bundler refusing it is censoring or applying its own policy); otherwise the EntryPoint's reason.
   * Throws when the simulation itself could not run.
   */
  simulateHandleOps?(op: UserOperationV07): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** ERC-20 balanceOf. Optional: migration then skips tokens it cannot read. */
  tokenBalance?(account: Address, token: Address): Promise<bigint>;
}

/**
 * R5: the UserOperationEvent scan could not cover every block, so attribution is unknown (not safe, not foreign).
 * scannedTo is the last block read completely (-1 when none).
 */
export class LogScanError extends CoreError {
  readonly scannedTo: bigint;
  /** @internal logs of the blocks that were read, so another endpoint can resume after scannedTo. */
  readonly partial: LandedUserOp[];
  constructor(message: string, scannedTo: bigint, partial: LandedUserOp[] = []) {
    super("CHAIN", message);
    this.scannedTo = scannedTo;
    this.partial = partial;
  }
}

/** R5: extra RpcChainReader settings. */
export interface ChainReaderOptions {
  /** Other RPC endpoints of the same chain, used for the log scan (and its head reads) when the main one fails. */
  fallbackUrls?: string[];
  /** A fallback is used only when it reports this chain id (default: the main endpoint's chain id). */
  expectedChainId?: number;
  /** Failed attempts per endpoint and chunk before moving to the next endpoint. Default 3. */
  logRetries?: number;
  /** Deadline of one eth_getLogs request, rate-limit backoff included. Default 20 000 ms. */
  logDeadlineMs?: number;
  /** Overall deadline of one landed-log scan (all chunks and fallbacks). Default 60 000 ms. */
  scanDeadlineMs?: number;
}

/** One included UserOp, from the EntryPoint's UserOperationEvent(userOpHash, sender, paymaster, nonce, success, ...). */
export interface LandedUserOp { userOpHash: Hex; nonce: bigint; success: boolean; blockNumber: bigint }

/** A-02: kept apart because the EntryPoint takes the prefund from the deposit first, but value only ever comes from the balance. */
export interface AccountFunds { balance: bigint; deposit: bigint }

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
  /** R5: the lowest current quote among several bundlers (FailoverBundler). */
  lowestGasPrice?(): Promise<GasPrice>;
}

type FetchFn = (input: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Tuning for RPC retries. Defaults suit the public QMS Testnet RPC. */
export interface RpcRetryOptions {
  /** Calls per JSON-RPC batch request. Default 100 (the public QMS Testnet RPC refuses larger batches). */
  batchSize?: number;
  /** Overall time budget for one batch() (all slices and retries). Default 90 000 ms. */
  deadlineMs?: number;
  /** Per-request timeout for single calls. Default 30 000 ms. */
  requestTimeoutMs?: number;
  /** First backoff delay after a rate-limit reply; doubled each time up to 8 000 ms. Default 500 ms. */
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const RATE_LIMITED = /rate limit|too many requests|HTTP 429/i;
/** An endpoint refusing the batch size itself, e.g. "Batch of more than 100 requests are not allowed". */
const BATCH_TOO_BIG = /batch[^]*?(more than|too (many|large|big)|exceed|limit|maximum)/i;
/** Batch slices in flight at once, and single calls in flight when an endpoint does not batch. */
const BATCH_PARALLEL = 4;
const SINGLE_PARALLEL = 8;
const MAX_DELAY_MS = 8000;

class RateLimited extends Error {}
export interface RpcErrorBody { message: string; code?: unknown; data?: unknown }
class RpcErrorReply { readonly error: RpcErrorBody; constructor(error: RpcErrorBody) { this.error = error; } }

/** ERC-4337 bundler rejection codes (EIP-7769): validation (-32500..-32507) and invalid fields (-32602). */
const REJECTION_CODES = new Set([-32500, -32501, -32502, -32503, -32504, -32505, -32506, -32507, -32602]);
/** An EntryPoint validation failure reason (AA10..AA99). */
export const AA_REASON = /\bAA[1-9][0-9]\b/;
const definiteRejection = (code: unknown, message: string): boolean => (typeof code === "number" && REJECTION_CODES.has(code)) || AA_REASON.test(message);

export class JsonRpc {
  private id = 0;
  readonly url: string;
  private readonly fetchFn: FetchFn;
  private readonly kind: "CHAIN" | "BUNDLER";
  private readonly o: Required<RpcRetryOptions>;
  /** Largest batch this endpoint is known to take; lowered when it refuses a batch size. */
  private maxBatch: number;
  constructor(url: string, fetchFn?: FetchFn, kind: "CHAIN" | "BUNDLER" = "CHAIN", retry: RpcRetryOptions = {}) {
    this.url = url;
    this.kind = kind;
    const pos = (v: number | undefined, d: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);
    this.o = {
      batchSize: Math.max(1, Math.floor(pos(retry.batchSize, 100))), deadlineMs: pos(retry.deadlineMs, 90_000), requestTimeoutMs: pos(retry.requestTimeoutMs, 30_000),
      baseDelayMs: pos(retry.baseDelayMs, 500), sleep: retry.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), now: retry.now ?? (() => Date.now()),
    };
    this.fetchFn = fetchFn ?? ((i, init) => (globalThis.fetch as unknown as FetchFn)(i, { ...init, signal: init.signal ?? AbortSignal.timeout(this.o.requestTimeoutMs) }));
    this.maxBatch = this.o.batchSize;
  }

  private outcome(what: string, rate = false) {
    // D-05: eth_sendUserOperation runs after the UserOp is signed, so a missing answer does not mean it was not delivered.
    return what === "eth_sendUserOperation"
      ? "the UserOp was already signed and may still land; check its status before retrying"
      : "nothing was signed, try again" + (rate ? " in a minute" : "") + " or set your own RPC";
  }

  private timedOut(what: string) {
    return new WalletError(this.kind, what + ": the RPC endpoint did not answer before the timeout; " + this.outcome(what));
  }

  private rateLimited(what: string) {
    return new WalletError(this.kind, what + ": the RPC endpoint is rate limiting requests; " + (what === "eth_sendUserOperation" ? this.outcome(what, true) : "nothing was signed, try again in a minute or set your own RPC"));
  }

  /** Sends the request and parses the JSON reply, failing with a clear error if either does not settle within ms. */
  private async fetchWithin(body: string, ms: number, what: string): Promise<{ ok: boolean; status: number; json: unknown; notJson?: boolean }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          let res: Awaited<ReturnType<FetchFn>>;
          try { res = await this.fetchFn(this.url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(Math.max(1, ms)) }); }
          // A refused connection or offline network rejects fetch itself; report it as this endpoint failing, not a raw TypeError.
          catch { throw new WalletError(this.kind, what + ": could not reach the endpoint"); }
          if (res.status === 429) return { ok: res.ok, status: res.status, json: undefined };
          // R4-06: a gateway's HTML 502/503/504 page is not JSON; report it as a failed reply, not a raw SyntaxError.
          try { return { ok: res.ok, status: res.status, json: await res.json() }; } catch { return { ok: res.ok, status: res.status, json: undefined, notJson: true }; }
        })(),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(this.timedOut(what)), Math.max(1, ms)); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  private async once<T>(method: string, params: unknown[], deadline: number, raw?: (e: RpcErrorBody) => T): Promise<T> {
    const left = deadline - this.o.now();
    if (left <= 0) throw this.timedOut(method);
    const res = await this.fetchWithin(JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }), Math.min(left, this.o.requestTimeoutMs), method);
    if (res.status === 429) throw new RateLimited();
    const send = method === "eth_sendUserOperation";
    const after = send ? "; " + this.outcome(method) : "";
    const err = (m: string) => (send ? new BundlerUncertain(m + after) : new WalletError(this.kind, m));
    if (res.notJson) throw err(method + ": HTTP " + res.status + " with a reply that is not JSON" + (send ? "" : "; " + this.outcome(method)));
    const j = res.json as { result?: T; error?: { message?: unknown; code?: unknown } };
    if (j?.error) {
      const m = String(j.error.message ?? "error");
      if (RATE_LIMITED.test(m)) throw new RateLimited();
      if (raw && res.status === 200) return raw({ message: m, code: j.error.code, data: (j.error as { data?: unknown }).data });
      // R4-06: only an HTTP 200 JSON-RPC error that is an ERC-4337 rejection proves the bundler refused the op.
      if (send && res.status === 200 && definiteRejection(j.error.code, m)) throw new BundlerRejection(method + ": " + m, typeof j.error.code === "number" ? j.error.code : undefined);
      throw err(method + ": " + (res.ok ? "" : "HTTP " + res.status + ", ") + m);
    }
    if (!res.ok) throw err(method + ": HTTP " + res.status);
    return j.result as T;
  }

  /** Retries rate-limited requests with exponential backoff until the deadline, then fails clearly. */
  private async withBackoff<R>(deadline: number, what: string, fn: () => Promise<R>): Promise<R> {
    for (let delay = this.o.baseDelayMs; ; delay = Math.min(delay * 2, MAX_DELAY_MS)) {
      try { return await fn(); } catch (e) {
        if (!(e instanceof RateLimited)) throw e;
        const t = this.o.now();
        if (t >= deadline) throw this.timedOut(what);
        if (t + delay >= deadline) throw this.rateLimited(what);
        await this.o.sleep(delay);
      }
    }
  }

  async call<T>(method: string, params: unknown[]): Promise<T> {
    const deadline = this.o.now() + Math.max(this.o.deadlineMs, this.o.requestTimeoutMs);
    try { return await this.withBackoff(deadline, method, () => this.once<T>(method, params, deadline)); }
    catch (e) { if (e instanceof RateLimited) throw this.rateLimited(method); throw e; }
  }

  /** R5: like call, but a JSON-RPC error reply (HTTP 200) is returned instead of thrown (e.g. revert data of eth_call). */
  async callOrError<T>(method: string, params: unknown[]): Promise<{ result: T } | { error: RpcErrorBody }> {
    const deadline = this.o.now() + Math.max(this.o.deadlineMs, this.o.requestTimeoutMs);
    try {
      const r = await this.withBackoff(deadline, method, () => this.once<unknown>(method, params, deadline, (error) => new RpcErrorReply(error)));
      return r instanceof RpcErrorReply ? { error: r.error } : { result: r as T };
    } catch (e) { if (e instanceof RateLimited) throw this.rateLimited(method); throw e; }
  }

  /**
   * JSON-RPC batch in slices of batchSize (100), BATCH_PARALLEL slices in flight, results in call order. A slice the
   * endpoint refuses for its size is split and the smaller size is kept for later batches; an endpoint that does not
   * batch gets individual calls (SINGLE_PARALLEL at a time). Rate-limit replies are retried with exponential backoff;
   * the whole batch shares one deadline, after which it fails with a clear CHAIN/BUNDLER error instead of hanging.
   */
  async batch<T>(calls: { method: string; params: unknown[] }[]): Promise<T[]> {
    const deadline = this.o.now() + this.o.deadlineMs;
    const size = this.maxBatch;
    const slices: [number, { method: string; params: unknown[] }[]][] = [];
    for (let i = 0; i < calls.length; i += size) slices.push([i, calls.slice(i, i + size)]);
    const out: T[] = new Array(calls.length);
    let next = 0;
    const worker = async () => {
      while (next < slices.length) {
        const [start, chunk] = slices[next++]!;
        const res = await this.withBackoff(deadline, "batch", () => this.batchOnce<T>(chunk, deadline));
        res.forEach((v, k) => { out[start + k] = v; });
      }
    };
    await Promise.all(Array.from({ length: Math.min(BATCH_PARALLEL, slices.length) }, worker));
    return out;
  }

  private async batchOnce<T>(chunk: { method: string; params: unknown[] }[], deadline: number): Promise<T[]> {
    let results: T[] | null = null;
    const left = deadline - this.o.now();
    if (left <= 0) throw this.timedOut("batch");
    try {
      const base = this.id;
      this.id += chunk.length;
      const res = await this.fetchWithin(JSON.stringify(chunk.map((c, k) => ({ jsonrpc: "2.0", id: base + k + 1, ...c }))), Math.min(left, this.o.requestTimeoutMs), "batch");
      if (res.status === 429) throw new RateLimited();
      const j = res.json as { id: number; result?: T; error?: { message?: string } }[] | { error?: { message?: string } };
      const errs = Array.isArray(j) ? j.map((r) => String(r?.error?.message ?? "")) : [String(j?.error?.message ?? "")];
      if (errs.some((m) => RATE_LIMITED.test(m))) throw new RateLimited();
      if (chunk.length > 1 && errs.some((m) => BATCH_TOO_BIG.test(m))) {
        const said = /(\d+)/.exec(errs.find((m) => BATCH_TOO_BIG.test(m)) ?? "");
        const limit = said && Number(said[1]) >= 1 && Number(said[1]) < chunk.length ? Number(said[1]) : Math.ceil(chunk.length / 2);
        const step = Math.max(1, Math.min(this.maxBatch, limit));
        this.maxBatch = step;
        const parts: T[] = [];
        for (let k = 0; k < chunk.length; k += step) parts.push(...await this.batchOnce<T>(chunk.slice(k, k + step), deadline));
        return parts;
      }
      if (res.ok && Array.isArray(j) && j.length === chunk.length && j.every((r) => r && r.error === undefined && r.result !== undefined)) {
        const byId = new Map(j.map((r) => [r.id, r.result as T]));
        if (chunk.every((_, k) => byId.has(base + k + 1))) results = chunk.map((_, k) => byId.get(base + k + 1)!);
      }
    } catch (e) {
      if (e instanceof RateLimited || e instanceof WalletError) throw e;
      results = null;
    }
    if (results) return results;
    const one: T[] = [];
    for (let k = 0; k < chunk.length; k += SINGLE_PARALLEL) one.push(...await Promise.all(chunk.slice(k, k + SINGLE_PARALLEL).map((c) => this.once<T>(c.method, c.params, deadline))));
    return one;
  }
}

const big = (h: unknown, what: string): bigint => {
  if (typeof h !== "string" || !isHex(h)) throw new WalletError("BUNDLER", "bad " + what + " from bundler");
  return BigInt(h);
};

/** keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)") */
export const USER_OPERATION_EVENT_TOPIC: Hex = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
/** Blocks per eth_getLogs request; halved when the endpoint refuses a range or a request fails, grown back after successes. */
const LOG_RANGE_BLOCKS = 50_000n;
const RANGE_REFUSED = /range|too many|limit|exceed|more than|too large|response size|query timeout|timed out/i;
/** Extracts an explicit block-range cap from RPC errors like "ranges over 100 blocks are not supported". */
function parseRangeLimit(message: string): bigint | null {
  const m = /(?:over|more than|max(?:imum)?|limit(?:\s+of)?|exceeds?)\s+(\d+)\s*blocks?/i.exec(message) ?? /(\d+)\s+blocks?\b/i.exec(message);
  if (!m) return null;
  const n = BigInt(m[1]!);
  return n >= 1n && n < LOG_RANGE_BLOCKS ? n : null;
}
/** Smallest chunk a failing (not range-refused) request is shrunk to before the endpoint counts as failed. */
const MIN_RETRY_SPAN = 1_000n;
/** FailedOp(uint256,string) and FailedOpWithRevert(uint256,string,bytes) selectors. */
const FAILED_OP = "0x220266b6";
const FAILED_OP_WITH_REVERT = "0x65c8fd4d";
/** Simulation sender and beneficiary for simulateHandleOps (no key; eth_call only). */
const SIM_FROM = "0x000000000000000000000000000000000000dEaD" as Address;

interface RawLog { address?: string; topics?: string[]; data?: string; blockNumber?: string; removed?: boolean }
interface LandedCache { scannedTo: bigint; scannedHash: string; logs: LandedUserOp[] }

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class RpcChainReader implements ChainReader {
  private readonly rpc: JsonRpc;
  /** R5: log scans use a shorter deadline, so a rate-limited chunk is retried smaller or on a fallback sooner. */
  private readonly logRpc: JsonRpc;
  private readonly fallbacks: { url: string; rpc: JsonRpc; ok?: boolean }[];
  private readonly expectedChainId?: number;
  private readonly logRetries: number;
  private readonly scanDeadlineMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly entryPoint: Address;
  /** R4-03: per account, logs up to a scanned block, so later calls only read newer blocks. Memory only. */
  private readonly landedCache = new Map<string, LandedCache>();
  /** Learned per-request eth_getLogs block span cap (e.g. 100 on free RPC plans) so we never double past it. */
  private maxLogSpan = LOG_RANGE_BLOCKS;
  /** Lower bound (<= deploy block) where the account had no code yet, so cold scans skip empty history. */
  private readonly deployFloor = new Map<string, bigint>();
  private readonly factory: Address;
  constructor(url: string, fetchFn?: FetchFn, entryPoint: Address = ENTRYPOINT_V07, factory: Address = PQ_ACCOUNT_FACTORY, retry: RpcRetryOptions = {}, opts: ChainReaderOptions = {}) {
    this.rpc = new JsonRpc(url, fetchFn, "CHAIN", retry);
    const logMs = typeof opts.logDeadlineMs === "number" && opts.logDeadlineMs > 0 ? opts.logDeadlineMs : 20_000;
    const logRetry = { ...retry, deadlineMs: Math.min(retry.deadlineMs ?? logMs, logMs), requestTimeoutMs: Math.min(retry.requestTimeoutMs ?? logMs, logMs) };
    this.logRpc = new JsonRpc(url, fetchFn, "CHAIN", logRetry);
    const seen = new Set([url]);
    this.fallbacks = (opts.fallbackUrls ?? []).filter((u) => typeof u === "string" && /^https?:\/\//i.test(u) && !seen.has(u) && (seen.add(u), true))
      .map((u) => ({ url: u, rpc: new JsonRpc(u, fetchFn, "CHAIN", logRetry) }));
    this.expectedChainId = opts.expectedChainId;
    this.logRetries = Math.max(1, Math.floor(opts.logRetries ?? 3));
    this.scanDeadlineMs = typeof opts.scanDeadlineMs === "number" && opts.scanDeadlineMs > 0 ? opts.scanDeadlineMs : 60_000;
    this.sleep = retry.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.entryPoint = entryPoint;
    this.factory = factory;
  }

  /** One eth_getLogs request, decoded and checked: every log must be a UserOperationEvent of this account inside the range. */
  private async getLogs(rpc: JsonRpc, account: Address, start: bigint, end: bigint): Promise<LandedUserOp[]> {
    const senderTopic = "0x" + "0".repeat(24) + account.slice(2).toLowerCase();
    const logs = await rpc.call<RawLog[]>("eth_getLogs", [{
      address: this.entryPoint, fromBlock: "0x" + start.toString(16), toBlock: "0x" + end.toString(16),
      topics: [USER_OPERATION_EVENT_TOPIC, null, senderTopic],
    }]);
    if (!Array.isArray(logs)) throw new WalletError("CHAIN", "eth_getLogs returned no list");
    const out: LandedUserOp[] = [];
    for (const l of logs) {
      if (l.removed) continue;
      const t = l.topics ?? [];
      if (t.length < 3 || String(t[0]).toLowerCase() !== USER_OPERATION_EVENT_TOPIC || String(t[2]).toLowerCase() !== senderTopic) continue;
      if (String(l.address ?? this.entryPoint).toLowerCase() !== this.entryPoint.toLowerCase()) continue;
      if (typeof l.data !== "string" || l.data.length < 2 + 128 || !/^0x[0-9a-fA-F]{64}$/.test(String(t[1]))) throw new WalletError("CHAIN", "malformed UserOperationEvent log");
      // R5: a log outside the requested range means the reply cannot be trusted to be this range's complete answer.
      if (typeof l.blockNumber !== "string" || !isHex(l.blockNumber)) throw new WalletError("CHAIN", "UserOperationEvent log without a block number");
      const bn = BigInt(l.blockNumber);
      if (bn < start || bn > end) throw new WalletError("CHAIN", "eth_getLogs returned a log outside the requested blocks");
      out.push({
        userOpHash: String(t[1]).toLowerCase() as Hex,
        nonce: BigInt("0x" + l.data.slice(2, 66)),
        success: BigInt("0x" + l.data.slice(66, 130)) !== 0n,
        blockNumber: bn,
      });
    }
    return out;
  }

  /**
   * R5: scans from..to on one endpoint. A refused range is halved (down to one block) without counting as a failure; any
   * other failure is retried with backoff on a halved chunk (down to MIN_RETRY_SPAN) up to logRetries times. Throws
   * LogScanError with the blocks read so far when the endpoint keeps failing.
   */
  private scanExpired(deadline: number): boolean { return Date.now() >= deadline; }

  private async scanWith(rpc: JsonRpc, account: Address, from: bigint, to: bigint, deadline = Date.now() + this.scanDeadlineMs): Promise<LandedUserOp[]> {
    const out: LandedUserOp[] = [];
    let cap = this.maxLogSpan;
    let span = cap, failures = 0;
    for (let start = from; start <= to; ) {
      if (this.scanExpired(deadline)) throw new LogScanError("eth_getLogs scan timed out before block " + start, start - 1n, out);
      const end = start + span - 1n < to ? start + span - 1n : to;
      try {
        out.push(...await this.getLogs(rpc, account, start, end));
        start = end + 1n;
        failures = 0;
        if (span < cap) span = span * 2n > cap ? cap : span * 2n;
      } catch (e) {
        // R5: "rate limiting" / "too many requests" contain "limit" but are not a refused range: retry smaller, then fail over.
        const refused = e instanceof WalletError && RANGE_REFUSED.test(e.message) && !RATE_LIMITED.test(e.message);
        if (refused && span > 1n) {
          const parsed = parseRangeLimit(e.message);
          span = parsed !== null && parsed < span ? parsed : span / 2n;
          if (span < cap) { cap = span; if (rpc === this.logRpc && span < this.maxLogSpan) this.maxLogSpan = span; }
          continue;
        }
        failures += 1;
        if (failures >= this.logRetries) throw new LogScanError("eth_getLogs for blocks " + start + "-" + end + " failed " + failures + " times (" + errText(e) + ")", start - 1n, out);
        if (span > MIN_RETRY_SPAN) span = span / 2n > MIN_RETRY_SPAN ? span / 2n : MIN_RETRY_SPAN;
        await this.sleep(Math.min(500 * 2 ** failures, 8000));
      }
    }
    return out;
  }

  /**
   * Finds a proven lower bound (<= deploy block) for an account using 3 batched eth_getCode probes, or returns null
   * when eth_getCode proves the account is undeployed at latest. Falls back to 0n on pruned nodes or mocks so no
   * block with a UserOperationEvent is ever skipped.
   */
  private async findDeployFloor(account: Address, latest: bigint): Promise<bigint | null> {
    const key = account.toLowerCase();
    const cached = this.deployFloor.get(key);
    if (cached !== undefined && cached <= latest) return cached;
    if (latest <= 1_000n) return 0n;
    try {
      const hasCode = (c: unknown) => typeof c === "string" && /^0x[0-9a-fA-F]+$/.test(c) && c.length > 2;
      const isEmpty = (c: unknown) => c === "0x" || c === "0x0";
      const [codeLatest, codeZero] = await this.rpc.batch<string>([
        { method: "eth_getCode", params: [account, "0x" + latest.toString(16)] },
        { method: "eth_getCode", params: [account, "0x0"] },
      ]);
      if (isEmpty(codeLatest)) return null;
      if (!hasCode(codeLatest) || !isEmpty(codeZero)) return 0n;
      let lo = 0n, hi = latest;
      for (let round = 0; round < 3 && hi - lo > 64n; round++) {
        const step = (hi - lo) / 16n;
        if (step <= 0n) break;
        const probes: bigint[] = [];
        for (let i = 1n; i < 16n; i++) { const b = lo + step * i; if (b < hi) probes.push(b); }
        const codes = await this.rpc.batch<string>(probes.map((b) => ({ method: "eth_getCode", params: [account, "0x" + b.toString(16)] })));
        let nextLo = lo, nextHi = hi;
        for (let i = 0; i < probes.length; i++) {
          if (hasCode(codes[i])) { nextHi = probes[i]!; break; }
          if (isEmpty(codes[i])) nextLo = probes[i]!;
          else return 0n;
        }
        lo = nextLo; hi = nextHi;
      }
      this.deployFloor.set(key, lo);
      return lo;
    } catch {
      return 0n;
    }
  }

  /** R5: a fallback is used only once it answered eth_chainId with the expected chain. */
  private async fallbackUsable(f: { rpc: JsonRpc; ok?: boolean }): Promise<boolean> {
    if (f.ok !== undefined) return f.ok;
    let want = this.expectedChainId;
    if (want === undefined) want = await this.chainId().catch(() => undefined);
    if (want === undefined) return false;
    const got = await f.rpc.call<Hex>("eth_chainId", []).then((h) => Number(BigInt(h))).catch(() => undefined);
    if (got === undefined) return false;
    f.ok = got === want;
    return f.ok;
  }

  /** R5: an RPC read on the main endpoint, then on each usable fallback. */
  private async callAny<T>(method: string, params: unknown[]): Promise<T> {
    let first: unknown;
    try { return await this.rpc.call<T>(method, params); } catch (e) { first = e; }
    for (const f of this.fallbacks) {
      if (!(await this.fallbackUsable(f))) continue;
      try { return await f.rpc.call<T>(method, params); } catch { /* next */ }
    }
    throw first;
  }

  /** R5: from..to across the main endpoint and the fallbacks; each resumes where the previous one stopped. */
  private async logsIn(account: Address, from: bigint, to: bigint, deadline = Date.now() + this.scanDeadlineMs): Promise<LandedUserOp[]> {
    const out: LandedUserOp[] = [];
    const endpoints: JsonRpc[] = [this.logRpc];
    let fallbacksAdded = false, next = from, idle = 0, i = 0;
    const why: string[] = [];
    while (next <= to) {
      if (this.scanExpired(deadline)) throw new LogScanError("transaction log scan timed out from block " + next, next - 1n, out);
      if (i >= endpoints.length) {
        if (!fallbacksAdded) {
          fallbacksAdded = true;
          for (const f of this.fallbacks) if (await this.fallbackUsable(f)) endpoints.push(f.rpc);
        }
        if (i >= endpoints.length) {
          if (idle >= endpoints.length) {
            throw new LogScanError("couldn't read the account's transaction logs from block " + next + " on " + endpoints.length + " RPC endpoint(s): " + why.join("; "), next - 1n, out);
          }
          i = 0;
        }
      }
      try {
        out.push(...await this.scanWith(endpoints[i]!, account, next, to, deadline));
        return out;
      } catch (e) {
        if (!(e instanceof LogScanError)) throw e;
        out.push(...e.partial);
        if (e.scannedTo >= next) { next = e.scannedTo + 1n; idle = 0; } else idle += 1;
        why.push(endpoints[i].url + ": " + e.message);
        i += 1;
      }
    }
    return out;
  }

  /**
   * R4-03 / R5: UserOperationEvent logs of this account from block 0 to the latest block, complete or not at all. Earlier
   * results are reused while the block they were scanned to is unchanged (same hash); only newer blocks are read. Fails
   * with LogScanError when any block range could not be read on any endpoint, or the head changed during the scan.
   */
  async landedUserOps(account: Address): Promise<LandedUserOp[]> {
    const key = account.toLowerCase();
    const head = await this.callAny<{ number: Hex; hash: Hex }>("eth_getBlockByNumber", ["latest", false]);
    if (!head || typeof head.number !== "string" || typeof head.hash !== "string") throw new LogScanError("the RPC returned no latest block", -1n);
    const latest = BigInt(head.number);
    const c = this.landedCache.get(key);
    let logs: LandedUserOp[] = [];
    let from = 0n;
    // VERIFY: with no landed cache there is no scanned head hash to compare, so a deployFloor cached by a scan that
    // failed before it could cache its head cannot be tied to the current fork. Drop it and probe again.
    if (!c) this.deployFloor.delete(key);
    if (c) {
      const b = c.scannedTo <= latest ? await this.callAny<{ hash: Hex } | null>("eth_getBlockByNumber", ["0x" + c.scannedTo.toString(16), false]) : null;
      if (b && String(b.hash).toLowerCase() === c.scannedHash) { logs = [...c.logs]; from = c.scannedTo + 1n; }
      else { this.landedCache.delete(key); this.deployFloor.delete(key); }
    }
    if (from === 0n && latest > 1_000n) {
      const floor = await this.findDeployFloor(account, latest);
      from = floor === null ? latest + 1n : floor;
    }
    if (from <= latest) logs.push(...await this.logsIn(account, from, latest, Date.now() + this.scanDeadlineMs));
    // R5: the scanned head must still be canonical, or the logs may mix two forks.
    const at = await this.callAny<{ hash: Hex } | null>("eth_getBlockByNumber", ["0x" + latest.toString(16), false]);
    if (!at || String(at.hash).toLowerCase() !== String(head.hash).toLowerCase()) {
      this.landedCache.delete(key);
      this.deployFloor.delete(key);
      throw new LogScanError("the chain reorganised while its logs were read; try again", -1n);
    }
    this.landedCache.set(key, { scannedTo: latest, scannedHash: String(at.hash).toLowerCase(), logs });
    return logs.map((l) => ({ ...l }));
  }

  async blockNumber(): Promise<bigint> { return BigInt(await this.callAny<Hex>("eth_blockNumber", [])); }

  private async headOf(rpc: JsonRpc): Promise<bigint> {
    const h = await rpc.call<{ number: Hex } | null>("eth_getBlockByNumber", ["latest", false]);
    if (!h || typeof h.number !== "string") throw new LogScanError("the RPC returned no latest block", -1n);
    return BigInt(h.number);
  }

  private async usableFallbacks(): Promise<{ url: string; rpc: JsonRpc }[]> {
    const out: { url: string; rpc: JsonRpc }[] = [];
    for (const f of this.fallbacks) if (await this.fallbackUsable(f)) out.push(f);
    return out;
  }

  /** Full scan of one endpoint from block 0 to its own head, checked canonical afterwards. */
  private async scanEndpoint(rpc: JsonRpc, account: Address): Promise<{ head: bigint; logs: LandedUserOp[] }> {
    const latest = await rpc.call<{ number: Hex; hash?: Hex } | null>("eth_getBlockByNumber", ["latest", false]);
    if (!latest || typeof latest.number !== "string") throw new LogScanError("the RPC returned no latest block", -1n);
    const head = BigInt(latest.number);
    const logs = head >= 0n ? await this.scanWith(rpc, account, 0n, head, Date.now() + this.scanDeadlineMs) : [];
    if (typeof latest.hash === "string") {
      const at = await rpc.call<{ hash?: Hex } | null>("eth_getBlockByNumber", ["0x" + head.toString(16), false]);
      if (!at || typeof at.hash !== "string" || at.hash.toLowerCase() !== latest.hash.toLowerCase()) {
        throw new LogScanError("the chain reorganised while its logs were read; try again", -1n);
      }
    } else if (await this.headOf(rpc) < head) {
      throw new LogScanError("the RPC's head moved backwards during the scan", -1n);
    }
    return { head, logs };
  }

  async crossCheckedLandedUserOps(account: Address): Promise<{ logs: LandedUserOp[]; disagreements: string[]; checked: number }> {
    const disagreements: string[] = [];
    const fbs = await this.usableFallbacks();
    if (this.fallbacks.length && !fbs.length) disagreements.push("no fallback RPC could be reached to cross-check the logs");
    const main = await this.scanEndpoint(this.logRpc, account);
    const union = new Map<string, LandedUserOp>();
    const key = (l: LandedUserOp) => l.userOpHash.toLowerCase() + ":" + l.nonce.toString();
    for (const l of main.logs) union.set(key(l), l);
    let checked = 1;
    for (const f of fbs) {
      let other: { head: bigint; logs: LandedUserOp[] };
      try { other = await this.scanEndpoint(f.rpc, account); } catch (e) {
        disagreements.push("fallback RPC " + f.url + " could not be read (" + errText(e) + ")");
        continue;
      }
      checked += 1;
      const top = main.head < other.head ? main.head : other.head;
      if (main.head !== other.head) disagreements.push("RPC heads differ (" + main.head + " vs " + other.head + " on " + f.url + "); one may be lagging");
      const a = new Set(main.logs.filter((l) => l.blockNumber <= top).map(key));
      const b = new Set(other.logs.filter((l) => l.blockNumber <= top).map(key));
      const onlyOther = [...b].filter((k) => !a.has(k)).length, onlyMain = [...a].filter((k) => !b.has(k)).length;
      if (onlyOther || onlyMain) disagreements.push("RPC logs differ (" + onlyOther + " only on " + f.url + ", " + onlyMain + " only on the main RPC)");
      for (const l of other.logs) if (!union.has(key(l))) union.set(key(l), l);
    }
    return { logs: [...union.values()], disagreements, checked };
  }

  private async usageOn(rpc: JsonRpc, account: Address, epoch: bigint, leaves: number[]): Promise<boolean[]> {
    // One batch() call: it slices to the endpoint's batch size and keeps several slices in flight.
    const res = await rpc.batch<Hex>(leaves.map((q) => this.ethCall(this.entryPoint,
      encodeFunctionData({ abi: ENTRYPOINT_ABI, functionName: "getNonce", args: [account, nonceKey(epoch, q)] }))));
    const out = res.map((h, k) => {
      const n = decodeFunctionResult({ abi: ENTRYPOINT_ABI, functionName: "getNonce", data: h }) as bigint;
      if (n >> 64n !== nonceKey(epoch, leaves[k]!)) throw new WalletError("CHAIN", "EntryPoint.getNonce returned a nonce for a different key");
      return (n & ((1n << 64n) - 1n)) > 0n;
    });
    if (out.length !== leaves.length) throw new WalletError("CHAIN", "incomplete leaf usage reply");
    return out;
  }

  async crossCheckedLeafUsage(account: Address, epoch: bigint, leaves: number[]): Promise<{ used: boolean[]; disagreements: string[]; checked: number }> {
    const disagreements: string[] = [];
    const fbs = await this.usableFallbacks();
    if (this.fallbacks.length && !fbs.length) disagreements.push("no fallback RPC could be reached to cross-check leaf usage");
    const used = await this.leafUsage(account, epoch, leaves);
    let checked = 1;
    for (const f of fbs) {
      let other: boolean[];
      try {
        const [hm, ho] = [await this.headOf(this.rpc), await this.headOf(f.rpc)];
        if (hm !== ho) disagreements.push("RPC heads differ (" + hm + " vs " + ho + " on " + f.url + "); one may be lagging");
        other = await this.usageOn(f.rpc, account, epoch, leaves);
      } catch (e) {
        disagreements.push("fallback RPC " + f.url + " could not be read (" + errText(e) + ")");
        continue;
      }
      checked += 1;
      const diff = leaves.filter((_, i) => used[i] !== other[i]);
      if (diff.length) disagreements.push("RPC leaf usage differs on key slot " + diff.join(", ") + " (" + f.url + ")");
      other.forEach((u, i) => { if (u) used[i] = true; });
    }
    return { used, disagreements, checked };
  }

  /**
   * E-03: evidence that a leaf was used: the EntryPoint nonce says so AND a UserOperationEvent of this account in the
   * same key carries that leaf. Both are read on the main RPC; a leaf without an event gets null.
   */
  async leafUseEvidence(account: Address, epoch: bigint, leaves: number[]): Promise<(Hex | null)[]> {
    if (!this.fallbacks.length) {
      const used = await this.leafUsage(account, epoch, leaves);
      const want = new Set(leaves.filter((_, i) => used[i]));
      if (!want.size) return leaves.map(() => null);
      const logs = await this.landedUserOps(account);
      const byLeaf = new Map<number, Hex>();
      for (const l of logs) {
        if (l.nonce >> 96n !== epoch || (l.nonce & ((1n << 64n) - 1n)) !== 0n) continue;
        const q = Number((l.nonce >> 64n) & 0xffffffffn);
        if (want.has(q) && !byLeaf.has(q)) byLeaf.set(q, l.userOpHash.toLowerCase() as Hex);
      }
      return leaves.map((q, i) => (used[i] ? byLeaf.get(q) ?? null : null));
    }
    const main = await this.leafUseEvidenceOn(this.rpc, this.logRpc, account, epoch, leaves);
    // A configured fallback must show the same event. A missing, lagging, or disagreeing fallback proves nothing,
    // so one RPC cannot move the counter on its own. No fallback configured keeps the single-RPC proof.
    const fbs = await this.usableFallbacks();
    if (fbs.length !== this.fallbacks.length) return leaves.map(() => null);
    for (const f of fbs) {
      let other: (Hex | null)[];
      try { other = await this.leafUseEvidenceOn(f.rpc, f.rpc, account, epoch, leaves); }
      catch { return leaves.map(() => null); }
      for (let i = 0; i < leaves.length; i++) {
        if (!main[i] || !other[i] || main[i] !== other[i]) main[i] = null;
      }
    }
    return main;
  }

  /** Nonce used on this endpoint, and the UserOperationEvent hash for that leaf on the same endpoint. */
  private async leafUseEvidenceOn(usageRpc: JsonRpc, logRpc: JsonRpc, account: Address, epoch: bigint, leaves: number[]): Promise<(Hex | null)[]> {
    const used = usageRpc === this.rpc ? await this.leafUsage(account, epoch, leaves) : await this.usageOn(usageRpc, account, epoch, leaves);
    const want = new Set(leaves.filter((_, i) => used[i]));
    if (!want.size) return leaves.map(() => null);
    const logs = (await this.scanEndpoint(logRpc, account)).logs;
    const byLeaf = new Map<number, Hex>();
    for (const l of logs) {
      if (l.nonce >> 96n !== epoch || (l.nonce & ((1n << 64n) - 1n)) !== 0n) continue;
      const q = Number((l.nonce >> 64n) & 0xffffffffn);
      if (want.has(q) && !byLeaf.has(q)) byLeaf.set(q, l.userOpHash.toLowerCase() as Hex);
    }
    return leaves.map((q, i) => (used[i] ? byLeaf.get(q) ?? null : null));
  }

  /** C-03: accountState on the main RPC and every usable fallback; any difference is a disagreement. */
  async crossCheckedAccountState(account: Address): Promise<{ states: AccountChainState[]; disagreements: string[]; checked: number }> {
    const main = await this.accountState(account);
    const states = [main];
    const disagreements: string[] = [];
    const fbs = await this.usableFallbacks();
    if (this.fallbacks.length && !fbs.length) disagreements.push("no fallback RPC could be reached to cross-check the account's key");
    const same = (a: AccountChainState, b: AccountChainState) =>
      a.deployed === b.deployed && (!a.deployed || (a.epoch === b.epoch && String(a.root).toLowerCase() === String(b.root).toLowerCase() && String(a.I).toLowerCase() === String(b.I).toLowerCase()));
    for (const f of fbs) {
      try {
        const other = await this.accountStateOn(f.rpc, account);
        states.push(other);
        if (!same(main, other)) disagreements.push("RPC " + f.url + " shows a different key for this account");
      } catch (e) {
        disagreements.push("fallback RPC " + f.url + " could not be read (" + errText(e) + ")");
      }
    }
    return { states, disagreements, checked: states.length };
  }

  async userOpsLandedSince(fromBlock: bigint): Promise<number> {
    const logs = await this.callAny<RawLog[]>("eth_getLogs", [{ address: this.entryPoint, fromBlock: "0x" + fromBlock.toString(16), toBlock: "latest", topics: [USER_OPERATION_EVENT_TOPIC] }]);
    if (!Array.isArray(logs)) throw new WalletError("CHAIN", "eth_getLogs returned no list");
    return logs.filter((l) => !l.removed).length;
  }

  async simulateHandleOps(op: UserOperationV07): Promise<{ ok: true } | { ok: false; reason: string }> {
    const data = handleOpsCalldata(op, SIM_FROM);
    const r = await this.rpc.callOrError<Hex>("eth_call", [{ from: SIM_FROM, to: this.entryPoint, data }, "latest"]);
    if ("result" in r) return { ok: true };
    const d = typeof r.error.data === "string" ? r.error.data : typeof (r.error.data as { data?: unknown })?.data === "string" ? (r.error.data as { data: string }).data : "";
    if (d.startsWith(FAILED_OP) || d.startsWith(FAILED_OP_WITH_REVERT)) {
      try {
        const [, reason] = decodeAbiParameters([{ type: "uint256" }, { type: "string" }], ("0x" + d.slice(10)) as Hex);
        return { ok: false, reason };
      } catch { /* fall through */ }
    }
    if (/revert/i.test(r.error.message) || d) return { ok: false, reason: r.error.message + (d ? " " + d.slice(0, 74) : "") };
    throw new WalletError("CHAIN", "handleOps simulation failed: " + r.error.message);
  }

  async chainId(): Promise<number> { return Number(BigInt(await this.rpc.call<Hex>("eth_chainId", []))); }

  private ethCall(to: Address, data: Hex) { return { method: "eth_call", params: [{ to, data }, "latest"] }; }

  async accountState(account: Address): Promise<AccountChainState> { return this.accountStateOn(this.rpc, account); }

  private async accountStateOn(rpc: JsonRpc, account: Address): Promise<AccountChainState> {
    const code = await rpc.call<Hex>("eth_getCode", [account, "latest"]);
    if (!code || code === "0x") return { deployed: false, epoch: 0n, root: null, I: null, leavesUsed: 0, pending: null, gasCostCapWei: null };
    const fns = ["keyEpoch", "lmsRoot", "lmsI", "leavesUsed", "pendingKeyRotation", "gasCostCapGwei"] as const;
    const [e, r, i, u, p, g] = await rpc.batch<Hex>(fns.map((fn) => this.ethCall(account, encodeFunctionData({ abi: ACCOUNT_ABI, functionName: fn }))));
    const dec = (fn: (typeof fns)[number], data: Hex) => decodeFunctionResult({ abi: ACCOUNT_ABI, functionName: fn, data }) as any;
    const [pI, pRoot, pAfter] = dec("pendingKeyRotation", p) as [Hex, Hex, number];
    // V2.2 has no rotationGasCostCapGwei (the call reverts). Any failure reads as null, which is the conservative
    // answer: the wallet then holds rotation ops to the normal on-chain cap.
    let rotationGasCostCapWei: bigint | null = null;
    try {
      const rc = await rpc.call<Hex>("eth_call", [{ to: account, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "rotationGasCostCapGwei" }) }, "latest"]);
      if (typeof rc === "string" && rc.length === 66) rotationGasCostCapWei = BigInt(decodeFunctionResult({ abi: ACCOUNT_ABI, functionName: "rotationGasCostCapGwei", data: rc }) as number | bigint) * 1_000_000_000n;
    } catch { rotationGasCostCapWei = null; }
    return {
      deployed: true,
      epoch: dec("keyEpoch", e) as bigint,
      root: (dec("lmsRoot", r) as Hex).toLowerCase() as Hex,
      I: (dec("lmsI", i) as Hex).toLowerCase() as Hex,
      leavesUsed: Number(dec("leavesUsed", u)),
      // V2.2 records a proposal in validation with executeAfter 0 until the execution call starts the delay
      // (half-pending). Such a rotation is pending: detect it by the pending root, not by executeAfter.
      pending: /^0x0*$/.test(pRoot) ? null : { I: pI.toLowerCase() as Hex, root: pRoot.toLowerCase() as Hex, executeAfter: Number(pAfter) },
      gasCostCapWei: BigInt(dec("gasCostCapGwei", g)) * 1_000_000_000n,
      rotationGasCostCapWei,
      finalizeTried: await this.readFinalizeTriedOn(rpc, account),
    };
  }

  private async readFinalizeTriedOn(rpc: JsonRpc, account: Address): Promise<boolean | null> {
    try {
      const rc = await rpc.call<Hex>("eth_call", [{ to: account, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "finalizeTried" }) }, "latest"]);
      if (typeof rc === "string" && rc.length >= 66) return Boolean(decodeFunctionResult({ abi: ACCOUNT_ABI, functionName: "finalizeTried", data: rc }));
    } catch { /* v2.2 has no getter */ }
    return null;
  }

  async tokenBalance(account: Address, token: Address): Promise<bigint> {
    const data = ("0x70a08231" + account.slice(2).toLowerCase().padStart(64, "0")) as Hex;
    const h = await this.rpc.call<Hex>("eth_call", [{ to: token, data }, "latest"]);
    return BigInt(h);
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

  async factoryAddress(I: Hex, root: Hex, dailyLimit: bigint, salt: bigint, factory: Address = this.factory): Promise<Address> {
    const h = await this.rpc.call<Hex>("eth_call", [{ to: factory, data: encodeFunctionData({ abi: FACTORY_ABI, functionName: "getAddress", args: [I, root, dailyLimit, salt] }) }, "latest"]);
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

  async accountFunds(account: Address): Promise<AccountFunds> {
    // R5: a network, RPC or decoding failure here says nothing about the funds: typed PREFUND_UNAVAILABLE (balance
    // unavailable), never a raw fetch error and never confused with real insufficient funds.
    try {
      const [bal, dep] = await Promise.all([
        this.rpc.call<Hex>("eth_getBalance", [account, "latest"]),
        this.rpc.call<Hex>("eth_call", [{ to: this.entryPoint, data: encodeFunctionData({ abi: ENTRYPOINT_ABI, functionName: "balanceOf", args: [account] }) }, "latest"]),
      ]);
      return { balance: BigInt(bal), deposit: decodeFunctionResult({ abi: ENTRYPOINT_ABI, functionName: "balanceOf", data: dep }) as bigint };
    } catch (e) {
      if (e instanceof WalletError && e.code === "PREFUND_UNAVAILABLE") throw e;
      throw new WalletError("PREFUND_UNAVAILABLE", "balance unavailable: " + (e instanceof Error ? e.message : String(e)) + "; nothing was signed");
    }
  }

  async spendInfo(account: Address): Promise<{ dailyLimit: bigint; remainingToday: bigint; pendingLimit?: bigint; pendingExecuteAfter?: number }> {
    const [l, r] = await this.rpc.batch<Hex>([
      this.ethCall(account, encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "dailyLimit" })),
      this.ethCall(account, encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "remainingToday" })),
    ]);
    let pendingVal: bigint | undefined, execAfter = 0;
    try {
      const p = await this.rpc.call<Hex>("eth_call", [{ to: account, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "pendingDailyLimit" }) }, "latest"]);
      if (typeof p === "string" && p.length >= 2 + 128) {
        const [pv, pa] = decodeFunctionResult({ abi: ACCOUNT_ABI, functionName: "pendingDailyLimit", data: p }) as readonly [bigint, number | bigint];
        pendingVal = pv; execAfter = Number(pa);
      }
    } catch { /* older account version without pendingDailyLimit */ }
    return {
      dailyLimit: decodeFunctionResult({ abi: ACCOUNT_ABI, functionName: "dailyLimit", data: l }) as bigint,
      remainingToday: decodeFunctionResult({ abi: ACCOUNT_ABI, functionName: "remainingToday", data: r }) as bigint,
      ...(execAfter > 0 ? { pendingLimit: pendingVal, pendingExecuteAfter: execAfter } : {}),
    };
  }
}

export class RpcBundlerClient implements BundlerClient {
  private readonly rpc: JsonRpc;
  private readonly entryPoint: Address;
  constructor(url: string, fetchFn?: FetchFn, entryPoint: Address = ENTRYPOINT_V07, retry: RpcRetryOptions = {}) {
    this.rpc = new JsonRpc(url, fetchFn, "BUNDLER", retry);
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
    const h = await this.rpc.call<unknown>("eth_sendUserOperation", [toRpcUserOp(op), this.entryPoint]);
    if (typeof h !== "string") throw new BundlerUncertain("eth_sendUserOperation: the bundler returned no userOpHash; the UserOp was already signed and may still land; check its status before retrying");
    return h.toLowerCase() as Hex;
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
