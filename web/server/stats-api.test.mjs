import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const handler = require("../api/stats.cjs");

const FACTORY = "0xc0e3f6e65979466694c74e10a09019a3279ded21";
const LATEST = 270_000;
const topic = (a) => `0x${"0".repeat(24)}${a.slice(2)}`;
const acct = (i) => `0x${(0xa000 + i).toString(16).padStart(40, "0")}`;

// 3 factory accounts; the EntryPoint has 1170 UserOperationEvents (more than the explorer's 1000-row page),
// 360 of them from PQ accounts.
const accounts = [acct(1), acct(2), acct(3)];
const created = accounts.map((a, i) => ({ blockNumber: 140458 + i, topics: ["0x0", topic(a)] }));
const userOps = Array.from({ length: 1170 }, (_, i) => {
  const sender = i < 360 ? accounts[i % 3] : acct(900);
  return { blockNumber: 89519 + i * 150, topics: ["0x0", "0x0", topic(sender)], data: `0x${"0".repeat(64)}${"0".repeat(63)}1${"0".repeat(128)}` };
});

function mockResponse() {
  const res = { headers: {}, code: 0, body: null };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.code = c; return res; };
  res.json = (o) => { res.body = o; return res; };
  res.end = () => res;
  return res;
}

function installFetch({ explorerDown = false, rpcDown = false } = {}) {
  const calls = { rpcLogs: 0, scan: 0 };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("qmsscan")) {
      calls.scan++;
      if (explorerDown) return { ok: false, status: 503, json: async () => ({}) };
      const q = new URL(u).searchParams;
      const from = Number(q.get("fromBlock"));
      const to = q.get("toBlock") === "latest" ? LATEST : Number(q.get("toBlock"));
      const all = q.get("address").toLowerCase() === FACTORY ? created : userOps;
      const rows = all.filter((l) => l.blockNumber >= from && l.blockNumber <= to).slice(0, 1000);
      return { ok: true, status: 200, json: async () => ({ message: "OK", result: rows }) };
    }
    if (u.includes("bundler")) return { ok: true, status: 200, json: async () => ({ result: "0x4c18" }) };
    const body = JSON.parse(init.body);
    const list = Array.isArray(body) ? body : [body];
    const out = list.map((c) => {
      if (c.method === "eth_blockNumber") return { id: c.id, result: `0x${LATEST.toString(16)}` };
      if (c.method === "eth_chainId") return { id: c.id, result: "0x4c18" };
      if (c.method === "eth_getLogs") {
        calls.rpcLogs++;
        return { id: c.id, error: { code: 15, message: "You reached Public endpoint rate limit" } };
      }
      return { id: c.id, error: { message: "unexpected" } };
    });
    if (rpcDown && list.some((c) => c.method === "eth_blockNumber")) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => (Array.isArray(body) ? out : out[0]) };
  };
  return calls;
}

const realFetch = globalThis.fetch;
async function call() {
  const res = mockResponse();
  await handler({ method: "GET", headers: {} }, res);
  return res.body;
}

describe("/api/stats", () => {
  beforeEach(() => handler.resetStatsCache());
  afterEach(() => { globalThis.fetch = realFetch; });

  it("counts every EntryPoint log even when the explorer caps one response at 1000 rows", async () => {
    const calls = installFetch();
    const body = await call();
    assert.equal(body.live, true);
    assert.equal(body.source, "qms-testnet-2-rpc");
    assert.equal(body.pqAccounts, 3);
    assert.equal(body.entryPointUserOps, 1170);
    assert.equal(body.pqUserOps, 360);
    assert.equal(body.pqUserOpsSucceeded, 360);
    assert.equal(calls.rpcLogs, 0, "no chunked RPC log scan when the explorer answers");
  });

  it("serves the last good live result when a refresh fails", async () => {
    installFetch();
    const first = await call();
    assert.equal(first.live, true);
    // Age the cached result past the freshness window, then make every upstream fail.
    const realNow = Date.now;
    Date.now = () => realNow() + 120_000;
    try {
      installFetch({ explorerDown: true, rpcDown: true });
      const cached = await call();
      assert.equal(cached.source, "cache");
      assert.equal(cached.live, false);
      assert.equal(cached.pqAccounts, 3);
      assert.equal(cached.entryPointUserOps, 1170);
      assert.equal(cached.updatedAt, first.updatedAt);
      assert.equal(cached.blockNumber, first.blockNumber);
    } finally {
      Date.now = realNow;
    }
  });

  it("falls back to the snapshot only when nothing live was ever collected", async () => {
    installFetch({ explorerDown: true, rpcDown: true });
    const body = await call();
    assert.equal(body.source, "snapshot");
    assert.equal(body.live, false);
    assert.equal(body.updatedAt, null);
  });

  it("waits before retrying the network after a failed refresh", async () => {
    const calls = installFetch({ explorerDown: true, rpcDown: true });
    const first = await call();
    assert.equal(first.source, "snapshot");
    const scans = calls.scan;
    const second = await call();
    assert.equal(second.source, "snapshot");
    assert.equal(calls.scan, scans, "a request during the pause must not scan again");
  });
});
