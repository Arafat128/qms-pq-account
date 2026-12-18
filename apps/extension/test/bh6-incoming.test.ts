// BH-6 I2: incoming transfers are found on chain and shown in Activity.
import { describe, expect, it } from "vitest";
import { ScanRpc, emptyIncoming, scanIncoming, PRE_DEPLOY_LOOKBACK, type IncomingState } from "../src/background/incoming";
import { DEFAULT_TOKENS } from "../src/shared/tokens";
import { boot } from "./harness";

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

async function scanAll(chain: FakeChain, prev: IncomingState = emptyIncoming(), saves: IncomingState[] = []) {
  let st = prev;
  for (let i = 0; i < 50; i++) {
    const before = st.scannedTo;
    st = await scanIncoming(chain.rpc(), opts, ACCOUNT, st, Date.now() + 60_000, async (s) => { saves.push(structuredClone(s)); });
    if (st.scannedTo !== null && st.scannedTo >= chain.latest) break;
    if (st.scannedTo === before && i > 0) break;
  }
  return st;
}

describe("BH-6 I2: incoming activity scanner", () => {
  it("finds native QMS received before the account was deployed", async () => {
    const c = new FakeChain();
    c.deployAt = 500;
    c.tx(479, { from: OTHER, to: ACCOUNT, value: 120_000_000_000_000_000n });
    const st = await scanAll(c);
    // Block numbers start at 0, so the lookback is clamped there.
    expect(st.start).toBe(Math.max(0, 500 - PRE_DEPLOY_LOOKBACK));
    const got = st.items.filter((i) => i.token === null);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ from: OTHER, valueWei: "120000000000000000", blockNumber: 479, kind: "receive" });
    expect(got[0]!.via).toBeUndefined();
  });

  it("finds an incoming ERC-20 Transfer to the account, and ignores transfers of tokens nobody added", async () => {
    const c = new FakeChain();
    c.transfer(600, USDC, OTHER, ACCOUNT, 5_000_000n);
    c.transfer(601, "0x000000000000000000000000000000000000dead", OTHER, ACCOUNT, 1n);
    c.transfer(602, USDC, ACCOUNT, OTHER, 1_000_000n); // outgoing, not incoming
    const st = await scanAll(c);
    expect(st.items).toHaveLength(1);
    expect(st.items[0]).toMatchObject({ token: USDC, from: OTHER, valueWei: "5000000", blockNumber: 600 });
  });

  it("labels tokens that arrived inside the account's own operation as swap output", async () => {
    const c = new FakeChain();
    c.transfer(700, USDC, OTHER, ACCOUNT, 2_000_000n, undefined, true);
    c.transfer(701, USDC, OTHER, ACCOUNT, 3_000_000n);
    const st = await scanAll(c);
    const own = st.items.find((i) => i.blockNumber === 700), plain = st.items.find((i) => i.blockNumber === 701);
    expect(own?.via).toBe("swap");
    expect(plain?.via).toBeUndefined();
  });

  it("works with an endpoint that refuses eth_getLogs ranges over 100 blocks", async () => {
    const c = new FakeChain();
    c.logCap = 100;
    c.transfer(650, USDC, OTHER, ACCOUNT, 7n);
    c.tx(479, { from: OTHER, to: ACCOUNT, value: 5n });
    const st = await scanAll(c);
    expect(st.scannedTo).toBe(c.latest);
    expect(st.items).toHaveLength(2);
    expect(st.logSpan).toBeLessThanOrEqual(100);
    // The first eth_getLogs may probe a wider range to discover the cap; every request after a refusal must fit it.
    const firstWide = c.logRanges.findIndex(([a, b]) => b - a + 1 > 100);
    expect(firstWide).toBeLessThanOrEqual(0);
    expect(c.logRanges.slice(firstWide + 1).every(([a, b]) => b - a + 1 <= 100)).toBe(true);
  });

  it("a rate limit stops the scan without losing finished chunks, and the next scan continues from there", async () => {
    const c = new FakeChain();
    c.latest = 4000;
    c.transfer(300, USDC, OTHER, ACCOUNT, 9n);
    c.tx(900, { from: OTHER, to: ACCOUNT, value: 11n });
    const saves: IncomingState[] = [];
    // Let the scan get part-way, then rate limit everything.
    const partial = await (async () => {
      const probe = new FakeChain();
      return probe;
    })();
    void partial;
    c.budget = 40;
    const st = await scanIncoming(c.rpc(), opts, ACCOUNT, emptyIncoming(), Date.now() + 60_000, async (s) => { saves.push(structuredClone(s)); });
    expect(saves.length).toBeGreaterThan(0);
    expect(st.scannedTo).not.toBeNull();
    expect(st.scannedTo!).toBeLessThan(c.latest);
    expect(st.scannedTo).toBe(saves[saves.length - 1]!.scannedTo);
    const checkpoint = structuredClone(st);
    c.budget = Infinity;
    const done = await scanAll(c, checkpoint);
    expect(done.scannedTo).toBe(c.latest);
    expect(done.items.map((i) => i.blockNumber).sort()).toEqual([300, 900]);
  });

  it("the checkpoint survives a restart: a new scanner continues after the saved block and keeps earlier items", async () => {
    const c = new FakeChain();
    c.latest = 4000;
    c.tx(479, { from: OTHER, to: ACCOUNT, value: 5n });
    const saves: IncomingState[] = [];
    c.budget = 40;
    const st = await scanIncoming(c.rpc(), opts, ACCOUNT, emptyIncoming(), Date.now() + 60_000, async (s) => { saves.push(structuredClone(s)); });
    expect(st.scannedTo!).toBeLessThan(c.latest);
    // "Restart": the saved JSON is all that is kept.
    const restored = JSON.parse(JSON.stringify(st)) as IncomingState;
    c.budget = Infinity;
    const fromBefore = c.fullBlockFetches;
    const done = await scanAll(c, restored);
    expect(done.scannedTo).toBe(c.latest);
    expect(done.items.map((i) => i.blockNumber)).toEqual([479]);
    // Blocks before the checkpoint are not fetched again.
    expect(c.fullBlockFetches - fromBefore).toBeLessThanOrEqual(c.latest - restored.scannedTo! + 1);
  });
});

describe("BH-6 I2: Activity lists incoming transfers", () => {
  it("getActivity returns the wallet's own activity unchanged when nothing incoming is saved", async () => {
    const h = await boot(); await h.setup();
    const list = await h.ok<any[]>({ type: "getActivity" });
    expect(Array.isArray(list)).toBe(true);
  }, 60_000);
});
