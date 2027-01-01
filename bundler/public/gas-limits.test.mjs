import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { GAS_MINIMUMS, gasMinimumError, loadGasMinimums } from "./gas-limits.mjs";
import { createProxyServer } from "./proxy.mjs";

const shared = JSON.parse(readFileSync(new URL("../../packages/userop-gas/limits.json", import.meta.url), "utf8"));

test("bundler minimums equal the shared gas config", () => {
  assert.deepEqual(loadGasMinimums(), {
    verificationGasLimit: shared.minimums.verificationGas,
    callGasLimit: shared.minimums.callGas,
    preVerificationGas: shared.minimums.preVerificationGas,
  });
  assert.deepEqual(GAS_MINIMUMS, loadGasMinimums());
});

test("a UserOp below a minimum names the field, the required value, and the given value", () => {
  const message = gasMinimumError({
    verificationGasLimit: "0x186a0",
    callGasLimit: "0x5208",
    preVerificationGas: "0x11170",
  });
  assert.equal(message, "preVerificationGas is below the minimum: required 90000, given 70000");
});

test("the proxy returns that error and does not forward the UserOp", async () => {
  let forwarded = 0;
  const upstream = http.createServer((_req, res) => {
    forwarded += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const proxy = createProxyServer({ upstreamHost: "127.0.0.1", upstreamPort: upstream.address().port });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const res = await fetch("http://127.0.0.1:" + proxy.address().port, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "eth_sendUserOperation",
        params: [{
          verificationGasLimit: "0x186a0",
          callGasLimit: "0x5208",
          preVerificationGas: "0x11170",
        }, "0x0000000071727De22E5E9d8BAf0edAc6f37da032"],
      }),
    });
    const body = await res.json();
    assert.equal(body.id, 7);
    assert.equal(body.error.message, "preVerificationGas is below the minimum: required 90000, given 70000");
    assert.equal(forwarded, 0);
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
});
