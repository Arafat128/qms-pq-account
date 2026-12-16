import { describe, expect, it } from "vitest";
import { JsonRpc, RpcChainReader } from "../src/chain.ts";
import { encodeFunctionResult } from "viem";
import { ENTRYPOINT_ABI } from "../src/userop.ts";
import { nonceKey } from "../src/userop.ts";

type Req = { id: number; method: string; params: unknown[] };
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** Virtual clock: sleeps advance time instantly, so backoff tests run fast and deterministically. */
function clock() {
  let t = 0;
  const delays: number[] = [];
  return { delays, now: () => t, sleep: async (ms: number) => { delays.push(ms); t += ms; } };
}

const qOf = (r: Req) => Number(BigInt("0x" + (r.params[0] as { data: string }).data.slice(-64)) & 0xffffffffn);
const nonceResult = (epoch: bigint, q: number, used = false) => encodeFunctionResult({ abi: ENTRYPOINT_ABI, functionName: "getNonce", result: (nonceKey(epoch, q) << 64n) | (used ? 1n : 0n) });

describe("RPC batching, rate-limit backoff and timeouts", () => {
  it("splits 1024 leaf reads into slices of 128 and keeps the order", async () => {
    const sizes: number[] = [];
    const fetchFn = async (_u: string, init: { body: string }) => {
      const req = JSON.parse(init.body) as Req[];
      sizes.push(Array.isArray(req) ? req.length : -1);
      if (!Array.isArray(req)) { const one = req as unknown as Req; return reply(200, { id: one.id, result: nonceResult(0n, qOf(one), qOf(one) % 2 === 1) }); }
      return reply(200, req.map((r) => ({ id: r.id, result: nonceResult(0n, qOf(r), qOf(r) % 2 === 1) })).reverse());
    };
    const c = new RpcChainReader("http://rpc.invalid", fetchFn as any);
    const leaves = Array.from({ length: 1024 }, (_, q) => q);
    const used = await c.leafUsage("0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a", 0n, leaves);
    expect(used).toHaveLength(1024);
    expect(used).toEqual(leaves.map((q) => q % 2 === 1));
    expect(sizes).toEqual([128, 128, 128, 128, 128, 128, 128, 128]);
  });

  it("backs off exponentially on the public RPC rate-limit reply, then succeeds", async () => {
    const ck = clock();
    let n = 0;
    const fetchFn = async (_u: string, init: { body: string }) => {
      const req = JSON.parse(init.body);
      n++;
      if (n <= 3) return reply(200, { jsonrpc: "2.0", error: { code: -32005, message: "You reached Public endpoint rate limit" } });
      return reply(200, (req as Req[]).map((r) => ({ id: r.id, result: "0x1" })));
    };
    const rpc = new JsonRpc("http://rpc.invalid", fetchFn as any, "CHAIN", { sleep: ck.sleep, now: ck.now });
    const out = await rpc.batch<string>(Array.from({ length: 10 }, () => ({ method: "eth_call", params: [] })));
    expect(out).toEqual(Array(10).fill("0x1"));
    expect(ck.delays).toEqual([500, 1000, 2000]);
  });

  it("treats HTTP 429 and per-item rate-limit errors as rate limits", async () => {
    const ck = clock();
    let n = 0;
    const fetchFn = async (_u: string, init: { body: string }) => {
      const req = JSON.parse(init.body) as Req[];
      n++;
      if (n === 1) return reply(429, {});
      if (n === 2) return reply(200, req.map((r, i) => (i === 1 ? { id: r.id, error: { message: "Too Many Requests" } } : { id: r.id, result: "0x2" })));
      return reply(200, req.map((r) => ({ id: r.id, result: "0x2" })));
    };
    const rpc = new JsonRpc("http://rpc.invalid", fetchFn as any, "CHAIN", { sleep: ck.sleep, now: ck.now });
    expect(await rpc.batch<string>([{ method: "eth_call", params: [] }, { method: "eth_call", params: [] }])).toEqual(["0x2", "0x2"]);
    expect(ck.delays).toEqual([500, 1000]);
  });

  it("gives up with a clear CHAIN error when rate limiting outlasts the deadline", async () => {
    const ck = clock();
    let n = 0;
    const fetchFn = async () => { n++; return reply(200, { error: { message: "You reached Public endpoint rate limit" } }); };
    const rpc = new JsonRpc("http://rpc.invalid", fetchFn as any, "CHAIN", { sleep: ck.sleep, now: ck.now, deadlineMs: 10_000 });
    const err = await rpc.batch([{ method: "eth_call", params: [] }]).catch((e) => e);
    expect(err.code).toBe("CHAIN");
    expect(err.message).toMatch(/rate limiting/);
    expect(ck.now()).toBeLessThan(10_000);
    expect(ck.delays).toEqual([500, 1000, 2000, 4000]);
    expect(n).toBe(5);
  });

  it("does not fall back to single calls (which would multiply requests) when a batch is rate limited", async () => {
    const ck = clock();
    const bodies: unknown[] = [];
    const fetchFn = async (_u: string, init: { body: string }) => { bodies.push(JSON.parse(init.body)); return reply(429, {}); };
    const rpc = new JsonRpc("http://rpc.invalid", fetchFn as any, "CHAIN", { sleep: ck.sleep, now: ck.now, deadlineMs: 3000 });
    await expect(rpc.batch(Array.from({ length: 128 }, () => ({ method: "eth_call", params: [] })))).rejects.toMatchObject({ code: "CHAIN" });
    expect(bodies.every((b) => Array.isArray(b))).toBe(true);
  });

  it("fails with a clear error instead of hanging when the endpoint never answers", async () => {
    const fetchFn = () => new Promise<never>(() => {});
    const rpc = new JsonRpc("http://rpc.invalid", fetchFn as any, "CHAIN", { requestTimeoutMs: 50, deadlineMs: 200 });
    const t0 = Date.now();
    const err = await rpc.batch([{ method: "eth_call", params: [] }]).catch((e) => e);
    expect(err.code).toBe("CHAIN");
    expect(err.message).toMatch(/timeout/);
    const err2: any = await rpc.call("eth_chainId", []).catch((e) => e);
    expect(err2.code).toBe("CHAIN");
    expect(err2.message).toMatch(/timeout/);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("still falls back to single calls when the endpoint does not support batches, and backs off there too", async () => {
    const ck = clock();
    let limited = 0;
    const fetchFn = async (_u: string, init: { body: string }) => {
      const req = JSON.parse(init.body);
      if (Array.isArray(req)) return reply(200, { error: { message: "batch not supported" } });
      if (limited < 2) { limited++; return reply(429, {}); }
      return reply(200, { id: req.id, result: "0x" + (req.id).toString(16) });
    };
    const rpc = new JsonRpc("http://rpc.invalid", fetchFn as any, "CHAIN", { sleep: ck.sleep, now: ck.now });
    const out = await rpc.batch<string>([{ method: "a", params: [] }, { method: "b", params: [] }, { method: "c", params: [] }]);
    expect(out).toHaveLength(3);
    expect(ck.delays.length).toBeGreaterThanOrEqual(1);
  });

  it("single calls back off on rate limits and report BUNDLER for the bundler client", async () => {
    const ck = clock();
    let n = 0;
    const fetchFn = async () => { n++; return n < 3 ? reply(429, {}) : reply(200, { result: "0x4c18" }); };
    const rpc = new JsonRpc("http://rpc.invalid", fetchFn as any, "BUNDLER", { sleep: ck.sleep, now: ck.now });
    expect(await rpc.call<string>("eth_chainId", [])).toBe("0x4c18");
    expect(ck.delays).toEqual([500, 1000]);
    const always = new JsonRpc("http://rpc.invalid", (async () => reply(429, {})) as any, "BUNDLER", { sleep: ck.sleep, now: ck.now, deadlineMs: 2000 });
    expect(await always.call("eth_chainId", []).catch((e) => e.code)).toBe("BUNDLER");
  });

  it("fails with a clear error when the reply body never arrives", async () => {
    const fetchFn = async () => ({ ok: true, status: 200, json: () => new Promise<never>(() => {}) });
    const rpc = new JsonRpc("http://rpc.invalid", fetchFn as any, "CHAIN", { requestTimeoutMs: 50, deadlineMs: 200 });
    const err: any = await rpc.batch([{ method: "eth_call", params: [] }]).catch((e) => e);
    expect(err.code).toBe("CHAIN");
    expect(err.message).toMatch(/timeout/);
  });
});
