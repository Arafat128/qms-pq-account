// B6-02 regression: rotation ops signed by released wallets (v1.1.0-v1.2.0, main 42940cf) must pass the proxy.
// Old propose: verification 400000, call 100000, preVerification 70000. Old cancel: 320000, 60000, 60000.
// Fails at 0a3fe1c (proxy answers "below the minimum"), passes with the legacy rotation floor.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createProxyServer } from "./proxy.mjs";

const ep = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const hex = (n) => "0x" + n.toString(16);
const proposeData = "0x15aaf972" + "11".repeat(16) + "22".repeat(32);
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

test("B6-02: legacy propose (pvg 70000) and cancel (pvg 60000) are forwarded", async () => {
  const [p, c] = await run([oldPropose, oldCancel]);
  assert.ok(p.forwarded, "legacy propose rejected: " + JSON.stringify(p.body.error));
  assert.ok(c.forwarded, "legacy cancel rejected: " + JSON.stringify(c.body.error));
});

test("B6-02: the legacy floor does not open ordinary sends or lower other fields", async () => {
  const plainSend = { ...base, callData: "0xb61d27f6" + "00".repeat(96), verificationGasLimit: hex(320000), callGasLimit: hex(70000), preVerificationGas: hex(66000) };
  const proposeTooLow = { ...oldPropose, preVerificationGas: hex(59999) };
  const cancelLowCall = { ...oldCancel, callGasLimit: hex(20000) };
  const wrapped = { ...base, callData: "0xb61d27f6" + "00".repeat(64) + proposeData.slice(2), verificationGasLimit: hex(320000), callGasLimit: hex(70000), preVerificationGas: hex(70000) };
  const [a, b, c, d] = await run([plainSend, proposeTooLow, cancelLowCall, wrapped]);
  assert.equal(a.forwarded, false, "plain send below 90000 was forwarded");
  assert.equal(b.forwarded, false, "propose below the legacy 60000 floor was forwarded");
  assert.equal(c.forwarded, false, "cancel with callGasLimit below 21000 was forwarded");
  assert.equal(d.forwarded, false, "execute() wrapping a propose selector got the legacy floor");
});
