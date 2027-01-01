// Released wallets (v1.1.0-v1.2.0) sign rotation ops below the shared 90000 minimum.
// Those operations must be rejected before they reach the mempool, with a message to update.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createProxyServer } from "./proxy.mjs";

const ep = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const hex = (n) => "0x" + n.toString(16);
const proposeData = "0x15aaf972" + "11".repeat(16) + "00".repeat(16) + "22".repeat(32);
const cancelData = "0x44100591";

async function run(ops) {
  let forwarded = 0;
  const upstream = http.createServer((req, res) => { forwarded++; req.resume(); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" })); }); });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const proxy = createProxyServer({ upstreamHost: "127.0.0.1", upstreamPort: upstream.address().port });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const out = [];
  try {
    for (const op of ops) {
      const before = forwarded;
      const r = await fetch("http://127.0.0.1:" + proxy.address().port + "/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendUserOperation", params: [op, ep] }) });
      out.push({ forwarded: forwarded > before, body: await r.json() });
    }
  } finally { proxy.close(); upstream.close(); }
  return out;
}

const base = { sender: "0x" + "33".repeat(20), nonce: "0x0", signature: "0x" };
const oldPropose = { ...base, callData: proposeData, verificationGasLimit: hex(400000), callGasLimit: hex(100000), preVerificationGas: hex(70000) };
const oldCancel = { ...base, callData: cancelData, verificationGasLimit: hex(320000), callGasLimit: hex(60000), preVerificationGas: hex(60000) };

test("legacy propose (pvg 70000) and cancel (pvg 60000) are rejected before the mempool", async () => {
  const [p, c] = await run([oldPropose, oldCancel]);
  assert.equal(p.forwarded, false, "legacy propose was forwarded");
  assert.equal(c.forwarded, false, "legacy cancel was forwarded");
  assert.match(p.body.error?.message ?? "", /Update to PQ Wallet v1\.2\.1/);
  assert.match(c.body.error?.message ?? "", /Update to PQ Wallet v1\.2\.1/);
});

test("a send below the shared minimum stays rejected and does not use the rotation update message", async () => {
  const plainSend = { ...base, callData: "0xb61d27f6" + "00".repeat(96), verificationGasLimit: hex(320000), callGasLimit: hex(70000), preVerificationGas: hex(70000) };
  const [a] = await run([plainSend]);
  assert.equal(a.forwarded, false, "plain send below 90000 was forwarded");
  assert.equal(a.body.error?.message, "preVerificationGas is below the minimum: required 90000, given 70000");
});
