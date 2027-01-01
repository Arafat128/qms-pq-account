import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createProxyServer } from "./proxy.mjs";

async function withProxy(fn) {
  let forwarded = 0;
  const upstream = http.createServer((req, res) => {
    forwarded += 1;
    let b = ""; req.on("data", (c) => (b += c));
    req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" })); });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const proxy = createProxyServer({ upstreamHost: "127.0.0.1", upstreamPort: upstream.address().port });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const url = "http://127.0.0.1:" + proxy.address().port + "/";
  const post = async (body, headers = {}) => {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try { await fn({ post, forwarded: () => forwarded }); } finally { proxy.close(); upstream.close(); }
}

const ok = { verificationGasLimit: "0x4e200", callGasLimit: "0x10000", preVerificationGas: "0x186a0" };
const ep = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";

test("B6-03: send with params as an object is rejected and not forwarded", async () => {
  await withProxy(async ({ post, forwarded }) => {
    const r = await post({ jsonrpc: "2.0", id: 1, method: "eth_sendUserOperation", params: { 0: { ...ok, preVerificationGas: "0x11170" }, 1: ep } });
    assert.equal(forwarded(), 0);
    assert.equal(r.body.error?.code, -32602);
  });
});

test("B6-03: unparseable gas values are rejected and not forwarded", async () => {
  await withProxy(async ({ post, forwarded }) => {
    for (const v of ["0X11170", "0x", "+70000", " 70000", "7e4", "0x11170 "]) {
      const before = forwarded();
      const r = await post({ jsonrpc: "2.0", id: 2, method: "eth_sendUserOperation", params: [{ ...ok, preVerificationGas: v }, ep] });
      assert.equal(forwarded(), before, "forwarded unparseable preVerificationGas " + JSON.stringify(v));
      assert.equal(r.body.error?.code, -32602, "no error for " + JSON.stringify(v));
    }
  });
});

test("B6-03: a missing gas field is rejected and not forwarded", async () => {
  await withProxy(async ({ post, forwarded }) => {
    const { preVerificationGas, ...missing } = ok;
    const r = await post({ jsonrpc: "2.0", id: 3, method: "eth_estimateUserOperationGas", params: [missing, ep] });
    assert.equal(forwarded(), 0);
    assert.equal(r.body.error?.code, -32602);
  });
});

test("B6-03: a valid op at the minimums is still forwarded", async () => {
  await withProxy(async ({ post, forwarded }) => {
    const r = await post({ jsonrpc: "2.0", id: 4, method: "eth_sendUserOperation", params: [{ verificationGasLimit: "0x186a0", callGasLimit: "0x5208", preVerificationGas: "0x15f90" }, ep] });
    assert.equal(forwarded(), 1);
    assert.equal(r.body.result, "0x1");
  });
});

test("B6-04: below-minimum sends count against the send rate limit", async () => {
  await withProxy(async ({ post }) => {
    const low = { ...ok, preVerificationGas: "0x11170" };
    let limited = 0;
    for (let i = 0; i < 25; i++) {
      const r = await post({ jsonrpc: "2.0", id: i, method: "eth_sendUserOperation", params: [low, ep] }, { "cf-connecting-ip": "9.9.9.9" });
      if (r.status === 429) limited += 1;
    }
    assert.ok(limited > 0, "25 below-minimum sends from one client were never rate limited");
  });
});
