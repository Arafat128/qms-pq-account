import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { encodeFunctionResult } from "viem";
import { RpcChainReader } from "../src/chain.ts";
import { ENTRYPOINT_ABI, nonceForLeaf, nonceKey } from "../src/userop.ts";
import { ENTRYPOINT_V07 } from "../src/constants.ts";
import { USER_OPERATION_EVENT_TOPIC } from "../src/chain.ts";
import { MemoryStorage } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

// Outside review: an RPC that answers eth_getLogs with success but an empty or partial list, a lagging RPC, and an
// endless rate limit. With fallback RPCs configured, rotation and recovery scans cross-check every endpoint.
const acct = "0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a" as Address;
const senderTopic = "0x" + "0".repeat(24) + acct.slice(2).toLowerCase();
const word = (n: bigint) => n.toString(16).padStart(64, "0");
const H = (b: string) => b.repeat(32);
const log = (h: string, q: number, block: bigint) => ({
  address: ENTRYPOINT_V07, topics: [USER_OPERATION_EVENT_TOPIC, "0x" + h, senderTopic, "0x" + "0".repeat(64)],
  data: "0x" + word(nonceForLeaf(0n, q)) + word(1n) + word(1n) + word(1n), blockNumber: "0x" + block.toString(16),
});
const quick = { sleep: async () => {}, deadlineMs: 200, requestTimeoutMs: 1000, baseDelayMs: 1 };

/** Fake endpoint: logs, head, used leaves, and optional behaviour per request. */
function endpoint(o: { latest: bigint; logs: any[]; used?: number[]; limitLogs?: boolean }) {
  const calls: string[] = [];
  const fetchFn = async (_u: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    const one = (r: any) => {
      calls.push(r.method);
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id: r.id, result });
      if (r.method === "eth_chainId") return ok("0x4c18");
      if (r.method === "eth_getBlockByNumber") {
        const n = r.params[0] === "latest" ? o.latest : BigInt(r.params[0]);
        return ok({ number: "0x" + n.toString(16), hash: "0x" + word(n + 7n) });
      }
      if (r.method === "eth_getLogs") {
        if (o.limitLogs) return { jsonrpc: "2.0", id: r.id, error: { code: -32005, message: "You reached Public endpoint rate limit" } };
        const from = BigInt(r.params[0].fromBlock), to = BigInt(r.params[0].toBlock);
        return ok(o.logs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to));
      }
      if (r.method === "eth_call") {
        const q = Number(BigInt("0x" + String(r.params[0].data).slice(-64)) & 0xffffffffn);
        return ok(encodeFunctionResult({ abi: ENTRYPOINT_ABI, functionName: "getNonce", result: (nonceKey(0n, q) << 64n) | ((o.used ?? []).includes(q) ? 1n : 0n) }));
      }
      throw new Error("unexpected " + r.method);
    };
    if (Array.isArray(body)) return { ok: true, status: 200, json: async () => body.map(one) };
    return { ok: true, status: 200, json: async () => one(body) };
  };
  return { fetchFn, calls };
}
function reader(eps: Record<string, ReturnType<typeof endpoint>>, fallbackUrls: string[] = [], logRetries = 3) {
  const route = async (u: string, init: { body: string }) => eps[u].fetchFn(u, init);
  return new RpcChainReader("http://main.invalid", route as any, undefined, undefined, quick, { fallbackUrls, logRetries, expectedChainId: 19480 });
}
const LOGS = [log(H("aa"), 1, 10n), log(H("bb"), 2, 20n)];

describe("cross-checked RPC scans", () => {
  it("main RPC returns success with no logs while the fallback shows the use: disagreement, and the union keeps the logs", async () => {
    const r = reader({ "http://main.invalid": endpoint({ latest: 100n, logs: [] }), "http://fb.invalid": endpoint({ latest: 100n, logs: LOGS }) }, ["http://fb.invalid"]);
    const x = await r.crossCheckedLandedUserOps(acct);
    expect(x.checked).toBe(2);
    expect(x.disagreements.join(" ")).toMatch(/RPC logs differ/);
    expect(x.logs).toHaveLength(2);
  });

  it("main RPC returns a partial list: disagreement", async () => {
    const r = reader({ "http://main.invalid": endpoint({ latest: 100n, logs: [LOGS[0]] }), "http://fb.invalid": endpoint({ latest: 100n, logs: LOGS }) }, ["http://fb.invalid"]);
    expect((await r.crossCheckedLandedUserOps(acct)).disagreements.join(" ")).toMatch(/RPC logs differ \(1 only/);
  });

  it("agreeing RPCs: no disagreement", async () => {
    const r = reader({ "http://main.invalid": endpoint({ latest: 100n, logs: LOGS }), "http://fb.invalid": endpoint({ latest: 100n, logs: LOGS }) }, ["http://fb.invalid"]);
    const x = await r.crossCheckedLandedUserOps(acct);
    expect(x.disagreements).toEqual([]);
    expect(x.logs).toHaveLength(2);
  });

  it("a lagging RPC (head behind the other) is a disagreement even when the logs it has agree", async () => {
    const r = reader({ "http://main.invalid": endpoint({ latest: 15n, logs: [LOGS[0]], used: [1] }), "http://fb.invalid": endpoint({ latest: 100n, logs: LOGS, used: [1, 2] }) }, ["http://fb.invalid"]);
    expect((await r.crossCheckedLandedUserOps(acct)).disagreements.join(" ")).toMatch(/heads differ/);
    const u = await r.crossCheckedLeafUsage(acct, 0n, [0, 1, 2, 3]);
    expect(u.used).toEqual([false, true, true, false]);
    expect(u.disagreements.join(" ")).toMatch(/heads differ|leaf usage differs/);
  });

  it("leaf usage that differs between RPCs is a disagreement, and a leaf is used if any RPC says so", async () => {
    const r = reader({ "http://main.invalid": endpoint({ latest: 100n, logs: [], used: [] }), "http://fb.invalid": endpoint({ latest: 100n, logs: [], used: [5] }) }, ["http://fb.invalid"]);
    const u = await r.crossCheckedLeafUsage(acct, 0n, [4, 5, 6]);
    expect(u.used).toEqual([false, true, false]);
    expect(u.disagreements.join(" ")).toMatch(/leaf usage differs on key slot 5/);
  });

  it("a configured fallback that cannot be reached leaves the scan not cross-checked: disagreement", async () => {
    const r = reader({ "http://main.invalid": endpoint({ latest: 100n, logs: LOGS }) }, ["http://down.invalid"]);
    const eps: any = { "http://main.invalid": endpoint({ latest: 100n, logs: LOGS }) };
    void eps;
    const x = await r.crossCheckedLandedUserOps(acct).catch((e) => e);
    expect(x.disagreements?.join(" ") ?? String(x)).toMatch(/no fallback RPC could be reached|could not be read/);
  });

  it("an endless rate limit is retried a bounded number of times, then fails (no endless loop)", async () => {
    const main = endpoint({ latest: 120_000n, logs: LOGS, limitLogs: true });
    const r = reader({ "http://main.invalid": main }, [], 3);
    await expect(r.landedUserOps(acct)).rejects.toThrow(/failed 3 times|rate limit/i);
    // Bounded: 3 attempts per chunk, and a failed chunk is halved down to MIN_RETRY_SPAN, so the count stays small.
    const n1 = main.calls.filter((c) => c === "eth_getLogs").length;
    expect(n1).toBeLessThanOrEqual(40);
    const x = await r.crossCheckedLandedUserOps(acct).catch((e) => e);
    expect(x).toBeInstanceOf(Error);
    expect(main.calls.filter((c) => c === "eth_getLogs").length - n1).toBeLessThanOrEqual(40);
  });
});

describe("wallet: RPC disagreement pauses ordinary sends", () => {
  it("a cross-checked scan that disagrees pauses ordinary sends with LEAF_UNVERIFIED until the RPCs agree or the owner acknowledges", async () => {
    const net = new FakeNet();
    let disagree = false;
    const chain: any = new Proxy(net, {
      get(t, p) {
        if (p === "crossCheckedLeafUsage") return async (a: Address, e: bigint, l: number[]) => ({ used: await t.leafUsage(a, e, l), disagreements: disagree ? ["RPC leaf usage differs on key slot 0"] : [], checked: 2 });
        if (p === "crossCheckedLandedUserOps") return async (a: Address) => ({ logs: await t.landedUserOps(a), disagreements: disagree ? ["RPC logs differ"] : [], checked: 2 });
        const v = (t as any)[p];
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false, chain });
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    disagree = true;
    await w.getLeafUsage(a.id);
    await expect(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 2n })).rejects.toMatchObject({ code: "LEAF_UNVERIFIED" });
    expect((await w.getForeignLeafAlert(a.id)).rpcDisagreement?.length).toBeGreaterThan(0);
    disagree = false;
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 3n })).status).toBe("included");
    expect(net.reuse).toEqual([]);
  }, 60_000);
});
