// Finds transfers INTO this wallet's account on chain, so the Activity tab can show them next to the wallet's own sends.
//
// Activity used to list only what this wallet itself did (sends, rotations). Incoming money was never collected.
// This scanner reads, read-only, from the configured RPC:
//   - ERC-20 Transfer(from, to = account) logs,
//   - WQMS Withdrawal(account, amount) logs: unwrapping WQMS pays native QMS to the account from the WQMS contract,
//   - native QMS sent by a plain transaction (tx.to == account, value > 0, receipt ok),
//   - native QMS sent by another smart account through an EntryPoint v0.7 handleOps bundle, whose UserOp calls
//     execute(account, value) / executeBatch(..., account, value, ...). The outer tx goes to the EntryPoint, so tx.to is
//     not the account and no log is emitted.
// Native QMS paid to the account by other contracts (a router's swap output, for example) moves inside the transaction
// and needs tracing, which the public QMS RPC does not offer ("method is not available on free plan"). Those stay
// invisible; this is a documented limitation.
//
// Tokens that arrive inside a transaction that carries this account's own UserOp (its swap or liquidity operation) are
// labelled "swap" instead of "received from" the pool or router that paid them.
//
// Scan range: from PRE_DEPLOY_LOOKBACK blocks before the account's deploy block (a counterfactual address can be funded
// before it is deployed), or a bounded lookback from the head when the account is not deployed yet. Progress is saved
// after every chunk, so a long first scan continues where it stopped, also after a browser restart. eth_getLogs ranges
// adapt to the endpoint's cap (100 blocks on the public QMS RPC free plan), like wallet-core's log scanner.

export interface IncomingItem {
  kind: "receive";
  txHash: string;
  userOpHash: null;
  to: null;
  from: string;
  valueWei: string;
  /** ERC-20 contract (lowercase) or null for native QMS. */
  token: string | null;
  logIndex: number | null;
  blockNumber: number;
  leaf: null;
  at: number;
  status: "included";
  /** "swap": arrived through this account's own UserOp (swap output, liquidity tokens, unwrap). */
  via?: "swap";
  /** Unknown ERC-20: raw units only, since its decimals are not known. */
  rawOnly?: boolean;
}

export interface IncomingState {
  v: 1;
  /** First block of the scan range; null until chosen. */
  start: number | null;
  /** Last block fully scanned; null before the first chunk. */
  scannedTo: number | null;
  scannedHash: string | null;
  /** Learned eth_getLogs range cap for this endpoint. */
  logSpan: number | null;
  items: IncomingItem[];
}

export const emptyIncoming = (): IncomingState => ({ v: 1, start: null, scannedTo: null, scannedHash: null, logSpan: null, items: [] });

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const WITHDRAWAL = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
const USEROP_EVENT = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
const HANDLE_OPS = "765e827f";
const EXECUTE = "b61d27f6";
const EXECUTE_BATCH = "47e1da2a";
const ZERO = "0x0000000000000000000000000000000000000000";

/** About 2.3 days of QMS Testnet blocks (~10 s each) before deployment, so funding sent before the first send is found. */
export const PRE_DEPLOY_LOOKBACK = 20_000;
const INITIAL_LOG_SPAN = 10_000;
const CHUNK_BLOCKS = 1_000;
const BLOCK_BATCH = 100;
const MAX_ITEMS = 200;
const REORG_REWIND = 20;
const PACE_MS = 120;
const RATE_RETRIES = 4;
const RATE_BACKOFF_MS = 1_000;
const RATE_BACKOFF_MAX_MS = 8_000;
/** Log windows asked for in one JSON-RPC batch. */
const LOG_BATCH = 10;

type Json = any;
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

class RpcFail extends Error {}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Text of a JSON-RPC error reply, or of every error inside a batch reply. */
function errText(j: Json): string {
  if (Array.isArray(j)) return j.map((r) => String(r?.error?.message ?? "")).join(" ");
  return String(j?.error?.message ?? "");
}

/** Minimal JSON-RPC client for the scanner: single calls and batches, errors carry the endpoint's message. */
export class ScanRpc {
  private id = 0;
  constructor(readonly url: string, private readonly fetchFn: FetchLike = (u, i) => fetch(u, { ...i, credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error" } as RequestInit) as any) {}

  /** Waits between retries after a rate-limit reply; the scan stops retrying once its deadline has passed. */
  deadline = Infinity;
  rateLimitHits = 0;
  /** Pause between HTTP requests, to stay under the public RPC's request rate. */
  paceMs = PACE_MS;
  /** First retry wait after a rate-limit reply (doubles each retry). */
  backoffMs = RATE_BACKOFF_MS;
  private lastPost = 0;

  private async postOnce(body: unknown): Promise<{ status: number; ok: boolean; j: Json; limited: boolean }> {
    const wait = this.lastPost + this.paceMs - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastPost = Date.now();
    let res;
    try { res = await this.fetchFn(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) }); }
    catch { throw new RpcFail("RPC unreachable"); }
    let j: Json;
    try { j = await res.json(); } catch { throw new RpcFail("RPC HTTP " + res.status + " with a reply that is not JSON"); }
    const limited = res.status === 429 || RATE_LIMITED.test(errText(j));
    return { status: res.status, ok: res.ok, j, limited };
  }

  private async post(body: unknown): Promise<Json> {
    for (let attempt = 0; ; attempt++) {
      const r = await this.postOnce(body);
      if (r.limited) {
        this.rateLimitHits++;
        const delay = Math.min(RATE_BACKOFF_MAX_MS, this.backoffMs * 2 ** attempt);
        if (attempt < RATE_RETRIES && Date.now() + delay < this.deadline) { await sleep(delay); continue; }
        throw new RpcFail("RPC rate limit (HTTP " + r.status + ")");
      }
      if (!r.ok && !(r.j && typeof r.j === "object" && !Array.isArray(r.j) && r.j.error)) throw new RpcFail("RPC HTTP " + r.status);
      return r.j;
    }
  }

  async call<T = Json>(method: string, params: unknown[]): Promise<T> {
    const j = await this.post({ jsonrpc: "2.0", id: ++this.id, method, params });
    if (j?.error) throw new RpcFail(method + ": " + String(j.error.message ?? "error"));
    if (!j || j.result === undefined || j.result === null) throw new RpcFail(method + ": empty reply");
    return j.result as T;
  }

  /** Batch of calls; falls back to single calls when the endpoint does not answer with a batch. */
  async batch<T = Json>(calls: { method: string; params: unknown[] }[]): Promise<T[]> {
    const out: T[] = [];
    for (let i = 0; i < calls.length; i += BLOCK_BATCH) {
      const chunk = calls.slice(i, i + BLOCK_BATCH);
      const base = this.id + 1;
      this.id += chunk.length;
      let j: Json = null;
      try { j = await this.post(chunk.map((c, k) => ({ jsonrpc: "2.0", id: base + k, ...c }))); } catch (e) { if (chunk.length === 1) throw e; }
      if (Array.isArray(j) && j.length === chunk.length) {
        const byId = new Map<number, Json>(j.map((r: Json) => [r?.id, r]));
        const got: T[] = [];
        let bad = false;
        for (let k = 0; k < chunk.length; k++) {
          const r = byId.get(base + k);
          if (!r || r.error !== undefined || r.result === undefined || r.result === null) { bad = true; break; }
          got.push(r.result as T);
        }
        if (!bad) { out.push(...got); continue; }
        const err = j.find((r: Json) => r?.error)?.error;
        if (err && RATE_LIMITED.test(String(err.message ?? ""))) throw new RpcFail("RPC rate limit: " + String(err.message));
        if (err && chunk.length === 1) throw new RpcFail(chunk[0]!.method + ": " + String(err.message ?? "error"));
      }
      for (const c of chunk) out.push(await this.call<T>(c.method, c.params));
    }
    return out;
  }
}

const hx = (n: number | bigint) => "0x" + BigInt(n).toString(16);
const num = (h: unknown) => Number(BigInt(String(h)));
const pad = (a: string) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();
const topicAddr = (t: unknown) => "0x" + String(t).slice(26).toLowerCase();
const isHex = (s: unknown): s is string => typeof s === "string" && /^0x[0-9a-fA-F]*$/.test(s);
const low = (s: unknown) => String(s ?? "").toLowerCase();

/** Reads 32-byte words and dynamic bytes from ABI data given as hex without 0x. Offsets are bytes. */
function abi(body: string) {
  const wordAt = (byteOff: number): string | null => { const s = body.slice(byteOff * 2, byteOff * 2 + 64); return s.length === 64 ? s : null; };
  const uintAt = (byteOff: number): bigint | null => { const s = wordAt(byteOff); return s === null ? null : BigInt("0x" + s); };
  const lenAt = (byteOff: number): number | null => { const n = uintAt(byteOff); return n === null || n > 100_000n ? null : Number(n); };
  const bytesAt = (byteOff: number): string | null => {
    const len = lenAt(byteOff);
    if (len === null) return null;
    const s = body.slice((byteOff + 32) * 2, (byteOff + 32 + len) * 2);
    return s.length === len * 2 ? s : null;
  };
  return { wordAt, uintAt, lenAt, bytesAt };
}

/** Native value that one UserOp's callData sends to account via execute / executeBatch. */
export function nativeToAccount(callData: string, account: string): bigint {
  if (!isHex(callData) || callData.length < 10) return 0n;
  const sel = callData.slice(2, 10).toLowerCase(), body = callData.slice(10).toLowerCase(), acct = account.slice(2).toLowerCase();
  const r = abi(body);
  if (sel === EXECUTE) {
    const dest = r.wordAt(0), value = r.uintAt(32);
    return dest !== null && dest.slice(24) === acct && value !== null ? value : 0n;
  }
  if (sel === EXECUTE_BATCH) {
    const od = r.uintAt(0), ov = r.uintAt(32);
    if (od === null || ov === null || od > 1_000_000n || ov > 1_000_000n) return 0n;
    const nd = r.lenAt(Number(od)), nv = r.lenAt(Number(ov));
    if (nd === null || nv === null) return 0n;
    let sum = 0n;
    for (let i = 0; i < Math.min(nd, nv); i++) {
      const d = r.wordAt(Number(od) + 32 + i * 32), v = r.uintAt(Number(ov) + 32 + i * 32);
      if (d !== null && d.slice(24) === acct && v !== null) sum += v;
    }
    return sum;
  }
  return 0n;
}

/** (sender, callData) of every UserOp in an EntryPoint v0.7 handleOps(PackedUserOperation[],address) call. */
export function decodeHandleOps(input: string): { sender: string; callData: string }[] {
  if (!isHex(input) || input.slice(2, 10).toLowerCase() !== HANDLE_OPS) return [];
  const body = input.slice(10).toLowerCase(), r = abi(body);
  const off = r.uintAt(0);
  if (off === null || off > 1_000_000n) return [];
  const base = Number(off), n = r.lenAt(base);
  if (n === null || n > 1000) return [];
  const out: { sender: string; callData: string }[] = [];
  for (let i = 0; i < n; i++) {
    const eo = r.uintAt(base + 32 + i * 32);
    if (eo === null || eo > 10_000_000n) break;
    // Each element is a dynamic struct; its offset is relative to the array's data (after the length word).
    const start = base + 32 + Number(eo);
    // PackedUserOperation v0.7 head: sender, nonce, initCode, callData, accountGasLimits, preVerificationGas, gasFees, paymasterAndData, signature.
    const sender = r.wordAt(start), cdOff = r.uintAt(start + 3 * 32);
    if (sender === null || cdOff === null || cdOff > 10_000_000n) continue;
    const cd = r.bytesAt(start + Number(cdOff));
    if (cd === null) continue;
    out.push({ sender: "0x" + sender.slice(24), callData: "0x" + cd });
  }
  return out;
}

export const incomingKey = (i: { txHash: string; token: string | null; logIndex: number | null }) => low(i.txHash) + ":" + (i.token ?? "native") + ":" + (i.logIndex ?? "");

const RANGE_REFUSED = /range|too many|limit|exceed|more than|too large|response size|query timeout|timed out/i;
const RATE_LIMITED = /rate limit|too many requests|HTTP 429/i;
function parseRangeLimit(message: string): number | null {
  const m = /(?:over|more than|max(?:imum)?|limit(?:\s+of)?|exceeds?)\s+(\d+)\s*blocks?/i.exec(message) ?? /(\d+)\s+blocks?\b/i.exec(message);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n < INITIAL_LOG_SPAN ? n : null;
}

export interface ScanOptions {
  entryPoint: string;
  wqms: string;
  /** Tokens whose decimals are known (default + custom). Others are shown as raw units, or skipped when unsolicited. */
  knownTokens: ReadonlySet<string>;
}

interface Candidate extends IncomingItem { unknownToken?: boolean }

/** Scans one chunk [from, to] and returns the incoming items found. Throws on RPC failure. */
async function scanChunk(rpc: ScanRpc, o: ScanOptions, account: string, from: number, to: number, state: { logSpan: number; spanKnown: boolean }): Promise<IncomingItem[]> {
  const acct = account.toLowerCase(), ep = o.entryPoint.toLowerCase(), wqms = o.wqms.toLowerCase();
  const found: Candidate[] = [];
  const ts = new Map<number, number>();
  const blockTs = async (bn: number) => {
    if (!ts.has(bn)) { const b = await rpc.call("eth_getBlockByNumber", [hx(bn), false]); ts.set(bn, num(b.timestamp) * 1000); }
    return ts.get(bn)!;
  };
  const receipts = new Map<string, Json>();
  const receipt = async (hash: string) => { const h = low(hash); if (!receipts.has(h)) receipts.set(h, await rpc.call("eth_getTransactionReceipt", [hash])); return receipts.get(h); };
  const ownOp = (rc: Json) => Array.isArray(rc?.logs) && rc.logs.some((l: Json) => low(l.address) === ep && low(l.topics?.[0]) === USEROP_EVENT && topicAddr(l.topics?.[2]) === acct);

  // Adaptive eth_getLogs over [from, to].
  const getLogs = async (filter: Record<string, unknown>) => {
    const logs: Json[] = [];
    let span = state.logSpan;
    for (let s = from; s <= to; ) {
      // Once the endpoint's range cap is known, ask for several windows in one JSON-RPC batch.
      if (state.spanKnown && span <= to - s + 1) {
        const wins: [number, number][] = [];
        for (let w = s; w <= to && wins.length < LOG_BATCH; w += span) wins.push([w, Math.min(w + span - 1, to)]);
        if (wins.length > 1) {
          let parts: Json[] | null = null;
          try { parts = await rpc.batch(wins.map(([a, b]) => ({ method: "eth_getLogs", params: [{ ...filter, fromBlock: hx(a), toBlock: hx(b) }] }))); }
          catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!(RANGE_REFUSED.test(msg) && !RATE_LIMITED.test(msg))) throw err;
            state.spanKnown = false;
          }
          if (parts) {
            if (parts.every((p) => Array.isArray(p))) {
              for (const p of parts) logs.push(...p);
              s = wins[wins.length - 1]![1] + 1;
              continue;
            }
          }
        }
      }
      const e = Math.min(s + span - 1, to);
      try {
        const part = await rpc.call("eth_getLogs", [{ ...filter, fromBlock: hx(s), toBlock: hx(e) }]);
        state.spanKnown = true;
        if (!Array.isArray(part)) throw new RpcFail("eth_getLogs returned no list");
        logs.push(...part);
        s = e + 1;
        if (span < state.logSpan) span = Math.min(state.logSpan, span * 2);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (RANGE_REFUSED.test(msg) && !RATE_LIMITED.test(msg) && span > 1) {
          const parsed = parseRangeLimit(msg);
          span = parsed !== null && parsed < span ? parsed : Math.max(1, Math.floor(span / 2));
          state.logSpan = Math.min(state.logSpan, span);
          continue;
        }
        throw err;
      }
    }
    if (span > state.logSpan) state.logSpan = span;
    return logs;
  };

  // 1. ERC-20 Transfer logs to the account.
  for (const l of await getLogs({ topics: [TRANSFER, null, pad(acct)] })) {
    if (l.removed || !Array.isArray(l.topics) || l.topics.length !== 3) continue; // ERC-721 Transfer has 4 topics
    if (low(l.topics[0]) !== TRANSFER || low(l.topics[2]) !== pad(acct)) continue;
    if (!isHex(l.data) || l.data.length < 66) continue;
    const value = BigInt(l.data.slice(0, 66));
    if (value === 0n) continue;
    const token = low(l.address), bn = num(l.blockNumber);
    const rc = await receipt(l.transactionHash);
    if (!rc || rc.status === "0x0") continue;
    const own = ownOp(rc);
    const known = o.knownTokens.has(token);
    // Unsolicited tokens nobody added are usually spam or address-poisoning bait: skip them. Tokens that arrived
    // through the account's own operation (for example LP tokens from adding liquidity) are kept.
    if (!known && !own) continue;
    found.push({
      kind: "receive", txHash: low(l.transactionHash), userOpHash: null, to: null, from: topicAddr(l.topics[1]), valueWei: value.toString(),
      token, logIndex: num(l.logIndex ?? "0x0"), blockNumber: bn, leaf: null, at: await blockTs(bn), status: "included",
      ...(own ? { via: "swap" as const } : {}), ...(known ? {} : { rawOnly: true }),
    });
  }

  // 2. WQMS withdrawn by the account itself: the WQMS contract pays native QMS to the account.
  for (const l of await getLogs({ address: wqms, topics: [WITHDRAWAL, pad(acct)] })) {
    if (l.removed || !isHex(l.data) || l.data.length < 66) continue;
    const value = BigInt(l.data.slice(0, 66));
    if (value === 0n) continue;
    const rc = await receipt(l.transactionHash);
    if (!rc || rc.status === "0x0") continue;
    const bn = num(l.blockNumber);
    found.push({ kind: "receive", txHash: low(l.transactionHash), userOpHash: null, to: null, from: wqms, valueWei: value.toString(), token: null, logIndex: num(l.logIndex ?? "0x0"), blockNumber: bn, leaf: null, at: await blockTs(bn), status: "included", ...(ownOp(rc) ? { via: "swap" as const } : {}) });
  }

  // 3. Native QMS: plain transactions to the account, and other accounts' UserOps that pay it.
  const nums: number[] = [];
  for (let b = from; b <= to; b++) nums.push(b);
  const blocks = await rpc.batch(nums.map((b) => ({ method: "eth_getBlockByNumber", params: [hx(b), true] })));
  for (const blk of blocks) {
    if (!blk || !Array.isArray(blk.transactions)) continue;
    const bn = num(blk.number), at = num(blk.timestamp) * 1000;
    ts.set(bn, at);
    for (const tx of blk.transactions) {
      if (typeof tx !== "object" || !tx.to) continue;
      const to_ = low(tx.to);
      if (to_ === acct && BigInt(tx.value ?? "0x0") > 0n && low(tx.from) !== acct) {
        const rc = await receipt(tx.hash);
        if (rc && rc.status !== "0x0") found.push({ kind: "receive", txHash: low(tx.hash), userOpHash: null, to: null, from: low(tx.from), valueWei: BigInt(tx.value).toString(), token: null, logIndex: null, blockNumber: bn, leaf: null, at, status: "included" });
      } else if (to_ === ep && typeof tx.input === "string" && tx.input.slice(2, 10).toLowerCase() === HANDLE_OPS && tx.input.toLowerCase().includes(acct.slice(2))) {
        const ops = decodeHandleOps(tx.input).filter((op) => op.sender !== acct && nativeToAccount(op.callData, acct) > 0n);
        if (!ops.length) continue;
        const rc = await receipt(tx.hash);
        if (!rc || rc.status === "0x0") continue;
        for (const op of ops) {
          const ev = (rc.logs ?? []).find((l: Json) => low(l.address) === ep && low(l.topics?.[0]) === USEROP_EVENT && topicAddr(l.topics?.[2]) === op.sender);
          if (ev && isHex(ev.data) && ev.data.length >= 2 + 128 && BigInt("0x" + ev.data.slice(2 + 64, 2 + 128)) === 0n) continue; // that UserOp failed
          if (!ev) continue;
          found.push({ kind: "receive", txHash: low(tx.hash), userOpHash: null, to: null, from: op.sender, valueWei: nativeToAccount(op.callData, acct).toString(), token: null, logIndex: num(ev.logIndex ?? "0x0"), blockNumber: bn, leaf: null, at, status: "included" });
        }
      }
    }
  }
  return found;
}

/** Deploy block of the account (first block with code), or null when it is not deployed at latest. */
async function deployBlock(rpc: ScanRpc, account: string, latest: number): Promise<number | null> {
  const empty = (c: unknown) => c === "0x" || c === "0x0";
  if (empty(await rpc.call("eth_getCode", [account, hx(latest)]))) return null;
  let lo = 0, hi = latest;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (empty(await rpc.call("eth_getCode", [account, hx(mid)]))) lo = mid + 1; else hi = mid;
  }
  return lo;
}

const blockHash = async (rpc: ScanRpc, bn: number) => low((await rpc.call("eth_getBlockByNumber", [hx(bn), false]))?.hash);

function mergeItems(items: IncomingItem[], found: IncomingItem[]): IncomingItem[] {
  const seen = new Set(items.map(incomingKey));
  const out = [...items];
  for (const f of found) if (!seen.has(incomingKey(f))) { seen.add(incomingKey(f)); out.push(f); }
  out.sort((a, b) => b.blockNumber - a.blockNumber || (b.logIndex ?? -1) - (a.logIndex ?? -1));
  return out.slice(0, MAX_ITEMS);
}

/**
 * Scans forward from the saved checkpoint in chunks until the head is reached, the deadline passes, or the RPC fails.
 * save() is called after every completed chunk, so progress survives a failure or a worker restart. Never throws.
 */
export async function scanIncoming(rpc: ScanRpc, o: ScanOptions, account: string, prev: IncomingState, deadline: number, save: (s: IncomingState) => Promise<void>): Promise<IncomingState> {
  let st: IncomingState = { ...emptyIncoming(), ...prev, items: [...(prev.items ?? [])] };
  try {
    const latest = num(await rpc.call("eth_blockNumber", []));
    if (st.start === null) {
      // A pruned (non-archive) RPC refuses eth_getCode at old blocks. Fall back to the bounded lookback from the head
      // instead of failing every scan before any progress is saved (wallet-core's deploy floor does the same).
      let dep: number | null;
      try { dep = await deployBlock(rpc, account, latest); } catch { dep = latest; }
      st.start = Math.max(0, (dep ?? latest) - PRE_DEPLOY_LOOKBACK);
    }
    let from = st.scannedTo === null ? st.start : st.scannedTo + 1;
    if (st.scannedTo !== null) {
      if (st.scannedTo > latest) { from = st.start; st = { ...st, scannedTo: null, scannedHash: null, items: [] }; }
      else if (st.scannedHash) {
        const h = await blockHash(rpc, st.scannedTo);
        if (h && h !== st.scannedHash) {
          from = Math.max(st.start, st.scannedTo - REORG_REWIND);
          st = { ...st, items: st.items.filter((i) => i.blockNumber < from), scannedTo: from - 1 >= st.start ? from - 1 : null, scannedHash: null };
        }
      }
    }
    rpc.deadline = deadline;
    const spanState = { logSpan: st.logSpan ?? INITIAL_LOG_SPAN, spanKnown: st.logSpan !== null };
    while (from <= latest && Date.now() < deadline) {
      const to = Math.min(from + CHUNK_BLOCKS - 1, latest);
      const found = await scanChunk(rpc, o, account, from, to, spanState);
      const hash = await blockHash(rpc, to);
      st = { ...st, scannedTo: to, scannedHash: hash, logSpan: spanState.logSpan, items: mergeItems(st.items, found) };
      await save(st);
      from = to + 1;
    }
    return st;
  } catch {
    return st;
  }
}

export const isZeroAddress = (a: string) => low(a) === ZERO;
