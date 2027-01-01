import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ALLOWED_METHODS, MAX_BODY_BYTES, RateLimiter, createProxyServer, extractClientIp } from "./proxy.mjs";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function req(port, { method = "POST", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ hostname: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

describe("bundler/public/proxy.mjs", () => {
  let upstreamServer;
  let upstreamPort;
  let upstreamHealthy = true;
  let seenMethods = [];
  let proxyServer;
  let proxyPort;
  let clock = 1_000_000;

  before(async () => {
    upstreamServer = http.createServer((request, response) => {
      const chunks = [];
      request.on("data", (c) => chunks.push(c));
      request.on("end", () => {
        if (!upstreamHealthy) {
          response.writeHead(503, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ error: "starting" }));
          return;
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        seenMethods.push(payload.method);
        const result = payload.method === "eth_chainId" ? "0x4c18" : { echoed: payload.method };
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result }));
      });
    });
    upstreamPort = await listen(upstreamServer);

    proxyServer = createProxyServer({
      upstreamHost: "127.0.0.1",
      upstreamPort,
      sendRateLimit: 2,
      readRateLimit: 5,
      rateWindowMs: 60_000,
      now: () => clock,
    });
    proxyPort = await listen(proxyServer);
  });

  after(async () => {
    await close(proxyServer);
    await close(upstreamServer);
  });

  it("GET and HEAD /health return 200 when upstream reports chain 0x4c18", async () => {
    upstreamHealthy = true;
    const g = await req(proxyPort, { method: "GET", path: "/health" });
    assert.equal(g.status, 200);
    assert.deepEqual(g.json, { ok: true, chainId: "0x4c18" });

    const h = await req(proxyPort, { method: "HEAD", path: "/health" });
    assert.equal(h.status, 200);
    assert.equal(h.text, "");
  });

  it("GET /health returns 503 when upstream is not ready", async () => {
    upstreamHealthy = false;
    const g = await req(proxyPort, { method: "GET", path: "/health" });
    assert.equal(g.status, 503);
    assert.deepEqual(g.json, { ok: false, status: "starting" });
    upstreamHealthy = true;
  });

  it("blocks /metrics and other non-root paths with 404", async () => {
    for (const p of ["/metrics", "/debug", "/rpc", "/v1/rpc"]) {
      const res = await req(proxyPort, { method: "GET", path: p });
      assert.equal(res.status, 404, `expected 404 for ${p}`);
    }
  });

  it("rejects non-POST requests on / with 405", async () => {
    for (const m of ["GET", "PUT", "DELETE", "OPTIONS"]) {
      const res = await req(proxyPort, { method: m, path: "/" });
      assert.equal(res.status, 405, `expected 405 for ${m}`);
    }
  });

  it("requires Content-Type: application/json (allowing charset)", async () => {
    const bad = await req(proxyPort, {
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    });
    assert.equal(bad.status, 415);

    const ok = await req(proxyPort, {
      headers: { "Content-Type": "application/json; charset=utf-8", "X-Forwarded-For": "10.0.0.1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.result, "0x4c18");
  });

  it("rejects bodies larger than 64 KB with 413", async () => {
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: ["a".repeat(MAX_BODY_BYTES + 100)] });
    const res = await req(proxyPort, {
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.2" },
      body: big,
    });
    assert.equal(res.status, 413);
    assert.equal(res.json.error.code, -32600);
  });

  it("rejects malformed JSON (-32700) and JSON-RPC batch arrays (-32600)", async () => {
    const badJson = await req(proxyPort, {
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.3" },
      body: "{not json",
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error.code, -32700);

    const batch = await req(proxyPort, {
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.3" },
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }]),
    });
    assert.equal(batch.status, 400);
    assert.equal(batch.json.error.code, -32600);
  });

  it("blocks disallowed methods with JSON-RPC -32601", async () => {
    for (const method of ["debug_bundler_clearState", "debug_bundler_dumpMempool", "boost_sendUserOperation", "pimlico_sendUserOperationNow", "eth_accounts"]) {
      const res = await req(proxyPort, {
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.4" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: [] }),
      });
      assert.equal(res.status, 403);
      assert.equal(res.json.id, 7);
      assert.equal(res.json.error.code, -32601);
    }
  });

  it("proxies all 7 allowed methods", async () => {
    let ipIdx = 10;
    for (const method of ALLOWED_METHODS) {
      const res = await req(proxyPort, {
        headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.1.0.${ipIdx++}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 42, method, params: method === "eth_sendUserOperation" || method === "eth_estimateUserOperationGas" ? [{ verificationGasLimit: "0x186a0", callGasLimit: "0x5208", preVerificationGas: "0x15f90" }, "0x0000000071727De22E5E9d8BAf0edAc6f37da032"] : [] }),
      });
      assert.equal(res.status, 200, `expected 200 for ${method}`);
      assert.equal(res.json.id, 42);
      assert.ok(res.json.result !== undefined);
    }
  });

  it("enforces per-IP rate limiting with stricter eth_sendUserOperation limit", async () => {
    const ip = "203.0.113.55";
    const post = (method) => req(proxyPort, {
      headers: { "Content-Type": "application/json", "X-Forwarded-For": `1.1.1.1, ${ip}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
    });

    // sendRateLimit is 2
    assert.equal((await post("eth_sendUserOperation")).status, 200);
    assert.equal((await post("eth_sendUserOperation")).status, 200);
    const sendLimited = await post("eth_sendUserOperation");
    assert.equal(sendLimited.status, 429);
    assert.ok(Number(sendLimited.headers["retry-after"]) >= 1);
    assert.equal(sendLimited.json.error.code, -32005);

    // readRateLimit is 5 (separate bucket)
    for (let i = 0; i < 5; i++) {
      assert.equal((await post("eth_chainId")).status, 200);
    }
    const readLimited = await post("eth_chainId");
    assert.equal(readLimited.status, 429);

    // Advancing clock resets the window
    clock += 61_000;
    assert.equal((await post("eth_sendUserOperation")).status, 200);
  });

  it("returns 503 JSON-RPC error when upstream is unreachable", async () => {
    const deadServer = createProxyServer({ upstreamHost: "127.0.0.1", upstreamPort: 1, upstreamTimeoutMs: 500 });
    const deadPort = await listen(deadServer);
    try {
      const res = await req(deadPort, {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "eth_chainId", params: [] }),
      });
      assert.equal(res.status, 503);
      assert.equal(res.json.id, 9);
      assert.equal(res.json.error.code, -32000);
    } finally {
      await close(deadServer);
    }
  });

  it("extractClientIp uses rightmost X-Forwarded-For entry and RateLimiter bounds memory", () => {
    const fakeReq = { headers: { "x-forwarded-for": "spoofed, 198.51.100.9" }, socket: { remoteAddress: "127.0.0.1" } };
    assert.equal(extractClientIp(fakeReq, true), "198.51.100.9");
    assert.equal(extractClientIp(fakeReq, false), "127.0.0.1");

    const limiter = new RateLimiter({ limit: 5, windowMs: 60_000, maxEntries: 3 });
    limiter.check("1.1.1.1");
    limiter.check("1.1.1.2");
    limiter.check("1.1.1.3");
    limiter.check("1.1.1.4");
    assert.equal(limiter.size, 3);
  });
});

// BH-7 W1: per-IP rate limiting behind Render's edge (Cloudflare -> Render proxy -> app).
// Observed Render header shape (arcjet live check, Nov 2025):
//   cf-connecting-ip: <client>
//   x-forwarded-for:  [<client-supplied spoof>,] <client>, <cloudflare edge 172.70.x>, <render internal 10.x>
// Invariant: two different real clients must not share one rate-limit bucket, and a client must not
// escape its bucket by varying a header it controls.

const listen2 = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));
const close2 = (s) => new Promise((r) => s.close(() => r()));
function post(port, headers) {
  return new Promise((resolve, reject) => {
    const q = http.request({ host: "127.0.0.1", port, method: "POST", path: "/", headers: { "content-type": "application/json", ...headers } }, (res) => {
      res.resume(); res.on("end", () => resolve(res.statusCode));
    });
    q.on("error", reject);
    q.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }));
  });
}
const renderHeaders = (client, spoof) => ({
  "cf-connecting-ip": client,
  "true-client-ip": client,
  "x-forwarded-for": [spoof, client, "172.70.247.28", "10.19.6.53"].filter(Boolean).join(", "),
});

describe("W1 proxy client IP behind Render", () => {
  let up, px, port;
  before(async () => {
    up = http.createServer((q, s) => { const c = []; q.on("data", (d) => c.push(d)); q.on("end", () => { const p = JSON.parse(Buffer.concat(c).toString()); s.writeHead(200, { "content-type": "application/json" }); s.end(JSON.stringify({ jsonrpc: "2.0", id: p.id, result: "0x4c18" })); }); });
    const upPort = await listen2(up);
    px = createProxyServer({ upstreamPort: upPort, readRateLimit: 3, sendRateLimit: 2 });
    port = await listen2(px);
  });
  after(async () => { await close2(px); await close2(up); });

  it("client B is not limited because client A used up its quota (shared rightmost XFF hop)", async () => {
    const a = [];
    for (let i = 0; i < 4; i++) a.push(await post(port, renderHeaders("198.51.100.10")));
    assert.deepEqual(a, [200, 200, 200, 429], "client A exhausts its own quota");
    const b = await post(port, renderHeaders("203.0.113.77"));
    assert.equal(b, 200, "client B must get its own bucket");
  });

  it("control: same client rotating a spoofed XFF prefix stays limited", async () => {
    // Same real client, rotating a client-supplied XFF prefix: must stay limited.
    const s1 = await post(port, renderHeaders("198.51.100.10", "9.9.9.9"));
    assert.equal(s1, 429);
  });
});

describe("BH-7 W1: extractClientIp prefers edge-set client IP headers", () => {
  const socket = { remoteAddress: "127.0.0.1" };
  it("uses cf-connecting-ip, then true-client-ip, over the shared rightmost X-Forwarded-For hop", () => {
    const xff = "198.51.100.10, 172.70.247.28, 10.19.6.53";
    assert.equal(extractClientIp({ headers: { "cf-connecting-ip": "198.51.100.10", "x-forwarded-for": xff }, socket }, true), "198.51.100.10");
    assert.equal(extractClientIp({ headers: { "true-client-ip": "203.0.113.77", "x-forwarded-for": xff }, socket }, true), "203.0.113.77");
    assert.equal(extractClientIp({ headers: { "cf-connecting-ip": "2001:DB8::1", "x-forwarded-for": xff }, socket }, true), "2001:db8::1");
  });
  it("ignores malformed edge headers and falls back to X-Forwarded-For", () => {
    const headers = { "cf-connecting-ip": "not an ip, <script>", "true-client-ip": "", "x-forwarded-for": "spoofed, 198.51.100.9" };
    assert.equal(extractClientIp({ headers, socket }, true), "198.51.100.9");
  });
  it("ignores proxy headers entirely when trustProxy is false", () => {
    const headers = { "cf-connecting-ip": "198.51.100.10", "true-client-ip": "198.51.100.10", "x-forwarded-for": "203.0.113.1" };
    assert.equal(extractClientIp({ headers, socket }, false), "127.0.0.1");
  });
});
