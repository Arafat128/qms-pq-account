// BH-7 regression tests: incoming Activity scan (handleOps selector, pruned-RPC deploy lookup, multi-UserOp dedupe).
// BH-6 I2: incoming transfers are found on chain and shown in Activity.
import { describe, expect, it } from "vitest";
import { ScanRpc, emptyIncoming, scanIncoming, PRE_DEPLOY_LOOKBACK, type IncomingState } from "../src/background/incoming";
import { DEFAULT_TOKENS } from "../src/shared/tokens";
import { createRequire } from "node:module";
// viem is a wallet-core dependency and is not installed in the extension package.
const { encodeFunctionData } = createRequire(new URL("../../../packages/wallet-core/package.json", import.meta.url))("viem") as typeof import("../../../packages/wallet-core/node_modules/viem");


const ACCOUNT = "0x2e664242bfca7e86d9ec566d66b5240480e5b22d";
const OTHER = "0xf596000000000000000000000000000000000001";
const EP = "0x0000000071727de22e5e9d8baf0edac6f37da032";
const WQMS = DEFAULT_TOKENS.find((t) => t.symbol === "WQMS")!.address.toLowerCase();
const USDC = DEFAULT_TOKENS.find((t) => t.symbol === "USDC")!.address.toLowerCase();
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const USEROP_EVENT = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
const hx = (n: number | bigint) => "0x" + BigInt(n).toString(16);
const pad = (a: string) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();
const word = (v: bigint) => v.toString(16).padStart(64, "0");
const hashOf = (n: number, salt = 0) => "0x" + (n * 7919 + salt).toString(16).padStart(64, "0");
const opts = { entryPoint: EP, wqms: WQMS, knownTokens: new Set(DEFAULT_TOKENS.map((t) => t.address.toLowerCase())) };

interface Tx { hash: string; from: string; to: string | null; value: bigint; input?: string }
interface Log { address: string; topics: string[]; data: string; blockNumber: number; transactionHash: string; logIndex: number }

class FakeChain {
  latest = 1000;
  deployAt: number | null = 500;
  blocks = new Map<number, Tx[]>();
  logs: Log[] = [];
  receipts = new Map<string, { status: string; logs: Log[] }>();
  logCap = 100;
  /** Number of upcoming requests answered with a rate-limit error. */
  limitNext = 0;
  /** Requests allowed before every further request is rate limited (Infinity = no limit). */
  budget = Infinity;
  requests = 0;
  logRanges: [number, number][] = [];
  fullBlockFetches = 0;

  tx(block: number, t: Partial<Tx> & { from: string; to: string | null; value?: bigint }) {
    const tx: Tx = { hash: t.hash ?? hashOf(block, (this.blocks.get(block)?.length ?? 0) + 1), input: "0x", value: 0n, ...t } as Tx;
    this.blocks.set(block, [...(this.blocks.get(block) ?? []), tx]);
    if (!this.receipts.has(tx.hash)) this.receipts.set(tx.hash, { status: "0x1", logs: [] });
    return tx;
  }
  transfer(block: number, token: string, from: string, to: string, value: bigint, txHash?: string, ownOp = false) {
    const tx = txHash ? { hash: txHash } : this.tx(block, { from, to: token, value: 0n });
    const rc = this.receipts.get(tx.hash)!;
    const log: Log = { address: token, topics: [TRANSFER, pad(from), pad(to)], data: "0x" + word(value), blockNumber: block, transactionHash: tx.hash, logIndex: rc.logs.length };
    rc.logs.push(log); this.logs.push(log);
    if (ownOp) rc.logs.push({ address: EP, topics: [USEROP_EVENT, hashOf(1), pad(ACCOUNT)], data: "0x" + word(1n) + word(0n) + word(1n) + word(1n), blockNumber: block, transactionHash: tx.hash, logIndex: rc.logs.length });
    return tx.hash;
  }

  private one(m: string, p: any[]): any {
    const n = (h: string) => Number(BigInt(h));
    switch (m) {
      case "eth_blockNumber": return hx(this.latest);
      case "eth_getCode": { const b = p[1] === "latest" ? this.latest : n(p[1]); return this.deployAt !== null && b >= this.deployAt ? "0x60006000" : "0x"; }
      case "eth_getBlockByNumber": {
        const b = n(p[0]);
        if (p[1]) this.fullBlockFetches++;
        const txs = (this.blocks.get(b) ?? []).map((t) => ({ hash: t.hash, from: t.from, to: t.to, value: hx(t.value), input: t.input ?? "0x" }));
        return { number: hx(b), hash: hashOf(b, 99), timestamp: hx(1_700_000_000 + b * 10), transactions: p[1] ? txs : txs.map((t) => t.hash) };
      }
      case "eth_getTransactionReceipt": { const r = this.receipts.get(String(p[0]).toLowerCase()); return r ? { status: r.status, logs: r.logs.map((l) => ({ ...l, blockNumber: hx(l.blockNumber), logIndex: hx(l.logIndex) })) } : null; }
      case "eth_getLogs": {
        const f = p[0], a = n(f.fromBlock), b = n(f.toBlock);
        this.logRanges.push([a, b]);
        if (b - a + 1 > this.logCap) return { error: { code: 35, message: "ranges over " + this.logCap + " blocks are not supported on free plan" } };
        const topics: (string | null)[] = f.topics ?? [];
        return this.logs.filter((l) => l.blockNumber >= a && l.blockNumber <= b && (!f.address || l.address.toLowerCase() === String(f.address).toLowerCase())
          && topics.every((t, i) => t === null || t === undefined || l.topics[i]?.toLowerCase() === t.toLowerCase()))
          .map((l) => ({ ...l, blockNumber: hx(l.blockNumber), logIndex: hx(l.logIndex) }));
      }
    }
    return { error: { code: -32601, message: "method not found" } };
  }

  fetch = async (_u: string, init: { body: string }) => {
    this.requests++;
    const body = JSON.parse(init.body);
    const limited = this.limitNext > 0 || this.requests > this.budget;
    if (this.limitNext > 0) this.limitNext--;
    if (limited) return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, error: { code: 429, message: "rate limit exceeded" } }) };
    const run = (c: any) => { const r = this.one(c.method, c.params); return r && typeof r === "object" && !Array.isArray(r) && "error" in r ? { jsonrpc: "2.0", id: c.id, error: r.error } : { jsonrpc: "2.0", id: c.id, result: r }; };
    return { ok: true, status: 200, json: async () => (Array.isArray(body) ? body.map(run) : run(body)) };
  };
  rpc() { const r = new ScanRpc("http://rpc.test", this.fetch as any); r.paceMs = 0; r.backoffMs = 0; return r; }
}

const PUO = { type: "tuple[]", components: [
  { name: "sender", type: "address" }, { name: "nonce", type: "uint256" }, { name: "initCode", type: "bytes" }, { name: "callData", type: "bytes" },
  { name: "accountGasLimits", type: "bytes32" }, { name: "preVerificationGas", type: "uint256" }, { name: "gasFees", type: "bytes32" },
  { name: "paymasterAndData", type: "bytes" }, { name: "signature", type: "bytes" }] } as const;
const HO_ABI = [{ type: "function", name: "handleOps", stateMutability: "nonpayable", inputs: [{ name: "ops", ...PUO }, { name: "beneficiary", type: "address" }], outputs: [] }] as const;
const EX_ABI = [
  { type: "function", name: "execute", stateMutability: "nonpayable", inputs: [{ name: "dest", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" }], outputs: [] },
  { type: "function", name: "executeBatch", stateMutability: "nonpayable", inputs: [{ name: "dest", type: "address[]" }, { name: "values", type: "uint256[]" }, { name: "datas", type: "bytes[]" }], outputs: [] },
] as const;
const Z32 = ("0x" + "0".repeat(64)) as `0x${string}`;
const execCall = (to: string, v: bigint) => encodeFunctionData({ abi: EX_ABI, functionName: "execute", args: [to as any, v, "0x"] });
const batchCall = (tos: string[], vs: bigint[]) => encodeFunctionData({ abi: EX_ABI, functionName: "executeBatch", args: [tos as any, vs, tos.map(() => "0x" as const)] });
const handleOps = (ops: { sender: string; callData: string }[]) => encodeFunctionData({ abi: HO_ABI, functionName: "handleOps", args: [ops.map((o) => ({ sender: o.sender as any, nonce: 0n, initCode: "0x" as const, callData: o.callData as any, accountGasLimits: Z32, preVerificationGas: 0n, gasFees: Z32, paymasterAndData: "0x" as const, signature: "0xab" as const })), ("0x" + "b".repeat(40)) as any] });
const SA = "0xa000000000000000000000000000000000000001";
const SB = "0xb000000000000000000000000000000000000002";
const ev = (sender: string, tx: string, idx: number, ok = true) => ({ address: EP, topics: [USEROP_EVENT, hashOf(idx + 1), pad(sender)], data: "0x" + word(1n) + word(ok ? 1n : 0n) + word(1n) + word(1n), blockNumber: 600, transactionHash: tx, logIndex: idx });

async function scanAll(chain: FakeChain) {
  let st = emptyIncoming();
  for (let i = 0; i < 50; i++) { st = await scanIncoming(chain.rpc(), opts, ACCOUNT, st, Date.now() + 60_000, async () => {}); if (st.scannedTo !== null && st.scannedTo >= chain.latest) break; }
  return st;
}

describe("B: native payments via handleOps", () => {
  it("sanity: one UserOp paying the account", async () => {
    const c = new FakeChain();
    const tx = c.tx(600, { from: OTHER, to: EP, value: 0n, input: handleOps([{ sender: SA, callData: execCall(ACCOUNT, 5n) }]) });
    c.receipts.set(tx.hash, { status: "0x1", logs: [ev(SA, tx.hash, 0)] });
    const st = await scanAll(c);
    expect(st.items.map((i) => [i.from, i.valueWei])).toEqual([[SA, "5"]]);
  });
  it("(a) two UserOps in one bundle paying the account", async () => {
    const c = new FakeChain();
    const tx = c.tx(600, { from: OTHER, to: EP, value: 0n, input: handleOps([{ sender: SA, callData: execCall(ACCOUNT, 5n) }, { sender: SB, callData: execCall(ACCOUNT, 7n) }]) });
    c.receipts.set(tx.hash, { status: "0x1", logs: [ev(SA, tx.hash, 0), ev(SB, tx.hash, 1)] });
    const st = await scanAll(c);
    expect(st.items.map((i) => [i.from, i.valueWei]).sort()).toEqual([[SA, "5"], [SB, "7"]]);
  });
  it("(b) one UserOp executeBatch with two native transfers to the account", async () => {
    const c = new FakeChain();
    const tx = c.tx(600, { from: OTHER, to: EP, value: 0n, input: handleOps([{ sender: SA, callData: batchCall([ACCOUNT, ACCOUNT], [5n, 7n]) }]) });
    c.receipts.set(tx.hash, { status: "0x1", logs: [ev(SA, tx.hash, 0)] });
    const st = await scanAll(c);
    expect(st.items.map((i) => [i.from, i.valueWei])).toEqual([[SA, "12"]]);
  });
});

describe("C: pruned RPC", () => {
  it("historical eth_getCode refused: incoming still found", async () => {
    const c = new FakeChain();
    c.latest = 5000; c.deployAt = 500;
    c.tx(3000, { from: OTHER, to: ACCOUNT, value: 9n });
    const base = c.fetch;
    (c as any).fetch = async (u: string, init: { body: string }) => {
      const b = JSON.parse(init.body);
      const bad = (q: any) => q.method === "eth_getCode" && q.params[1] !== "latest" && Number(BigInt(q.params[1])) < c.latest - 128;
      const e = (q: any) => ({ jsonrpc: "2.0", id: q.id, error: { code: -32000, message: "missing trie node" } });
      if (Array.isArray(b) ? b.some(bad) : bad(b)) return { ok: true, status: 200, json: async () => (Array.isArray(b) ? b.map((q: any) => (bad(q) ? e(q) : { jsonrpc: "2.0", id: q.id, result: "0x" })) : e(b)) };
      return base(u, init);
    };
    const st = await scanAll(c);
    expect(st.items.map((i) => i.blockNumber)).toEqual([3000]);
  });
});
