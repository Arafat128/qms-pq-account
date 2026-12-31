import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createProxyServer } from "./proxy.mjs";

async function startMockUpstream() {
  let healthProbes = 0;
  let estimates = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body.method === "eth_chainId") {
        healthProbes++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x4c18" }));
        return;
      }
      if (body.method === "eth_estimateUserOperationGas") {
        estimates++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { callGasLimit: "0x10000" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: null }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: server.address().port, stats: () => ({ healthProbes, estimates }) };
}

test("PQO-03a: rapid GET /health requests must not amplify 1:1 into upstream Alto eth_chainId calls", async () => {
  const up = await startMockUpstream();
  const proxy = createProxyServer({ upstreamHost: "127.0.0.1", upstreamPort: up.port });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const port = proxy.address().port;
  try {
    const reqs = Array.from({ length: 45 }, () => fetch(`http://127.0.0.1:${port}/health`));
    const resps = await Promise.all(reqs);
    assert.ok(resps.every((r) => r.status === 200 || r.status === 429));
    // With caching/coalescing or rate limiting, 30 simultaneous /health hits must not trigger 30 upstream RPC calls.
    const rateLimited = resps.filter((r) => r.status === 429).length;
    assert.ok(
      rateLimited >= 10 && up.stats().healthProbes <= 30,
      `Expected /health to be rate-limited (>=10 429s) and <=30 upstream probes for 45 requests, got ${rateLimited} 429s and ${up.stats().healthProbes} upstream probes`
    );
  } finally {
    proxy.close();
    up.server.close();
  }
});

test("PQO-03b: expensive eth_estimateUserOperationGas must be rate-limited under sendRateLimit (not 60/min readLimit)", async () => {
  const up = await startMockUpstream();
  const proxy = createProxyServer({ upstreamHost: "127.0.0.1", upstreamPort: up.port, sendRateLimit: 10, readRateLimit: 60 });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const port = proxy.address().port;
  try {
    const statuses = [];
    for (let i = 0; i < 15; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "eth_estimateUserOperationGas", params: [{}, "0x0000000071727De22E5E9d8BAf0edAc6f37da032"] }),
      });
      statuses.push(r.status);
    }
    const limited = statuses.filter((s) => s === 429).length;
    assert.ok(limited >= 5, `Expected >= 5 rate-limited responses (429) out of 15 estimate calls, got ${limited} (statuses: ${statuses.join(",")})`);
  } finally {
    proxy.close();
    up.server.close();
  }
});
