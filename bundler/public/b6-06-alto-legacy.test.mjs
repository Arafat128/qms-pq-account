// B6-06: v1.2.1 rotation operations meet Alto API v2's required preVerificationGas.
// Legacy underpriced rotation operations are rejected by the proxy before they reach the mempool,
// and the JSON-RPC error tells the caller to update to PQ Wallet v1.2.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { createProxyServer } from "./proxy.mjs";

const { addToMempoolIfValid } = await import("@pimlico/alto/esm/rpc/methods/eth_sendUserOperation.js").catch(async () =>
  import(pathToFileURL(new URL("../node_modules/@pimlico/alto/esm/rpc/methods/eth_sendUserOperation.js", import.meta.url).pathname).href));

const ep = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const proposeData = "0x15aaf972" + "11".repeat(16) + "00".repeat(16) + "22".repeat(32);

function altoOp(kind, extra = {}) {
  const v121 = kind === "propose"
    ? { callGasLimit: 21000n, verificationGasLimit: 480000n, preVerificationGas: 90000n }
    : { callGasLimit: 21000n, verificationGasLimit: 100000n, preVerificationGas: 90005n };
  return {
    sender: "0x" + "33".repeat(20), nonce: 1008n << 64n, factory: null, factoryData: null,
    callData: kind === "propose" ? proposeData : "0x44100591",
    ...v121,
    maxFeePerGas: 1n, maxPriorityFeePerGas: 1n,
    paymaster: null, paymasterVerificationGasLimit: null, paymasterPostOpGasLimit: null, paymasterData: null,
    signature: "0x" + "11".repeat(2508), ...extra
  };
}

async function submit(userOp) {
  const config = { chainId: 19480,
    entrypoints: [ep], chainType: "geth", supportsEip7623: false, utilityWalletAddress: "0x" + "55".repeat(20),
    maxGasPerUserOp: 7000000n, executorGasMultiplier: 100,
    transactionGasStipend: 21000n, calldataZeroByteGas: 4n, calldataNonZeroByteGas: 16n,
    eip7623FloorPerTokenGas: 10n, eip7623TokensPerNonzeroByte: 4n,
    v7CallGasLimitMultiplier: 100, v7PaymasterPostOpGasLimitMultiplier: 120
  };
  const rpcHandler = {
    config,
    ensureEntryPointIsSupported() {},
    getNonceSeq: async () => 0n,
    validateUserOpGasPrice: async () => [true, ""],
    validateUserOpFields: () => [true, ""],
    validateEip7702Auth: async () => [true, ""],
    validator: { validateUserOp: async () => ({}) },
    mempool: { getQueuedOutstandingUserOps: async () => [], add: async () => [true, null], checkEntityMultipleRoleViolation: async () => {} },
    reputationManager: { checkReputation() {} },
    eventManager: new Proxy({}, { get: () => () => {} }),
    logger: { info() {}, warn() {}, debug() {}, error() {} }
  };
  try { await addToMempoolIfValid({ rpcHandler, userOp, entryPoint: ep, apiVersion: "v2" }); return "accepted"; }
  catch (e) { return String(e.message ?? e); }
}

test("B6-06: Alto API v2 accepts v1.2.1 rotation operations", async () => {
  assert.equal(await submit(altoOp("propose")), "accepted");
  assert.equal(await submit(altoOp("cancel")), "accepted");
});

test("B6-06: Alto API v2 still rejects legacy underpriced rotation operations", async () => {
  assert.match(await submit(altoOp("propose", { preVerificationGas: 70000n, callGasLimit: 100000n, verificationGasLimit: 400000n })), /preVerificationGas is not enough/);
  assert.match(await submit(altoOp("cancel", { preVerificationGas: 60000n, callGasLimit: 60000n, verificationGasLimit: 320000n })), /preVerificationGas is not enough/);
});

test("B6-06: the proxy rejects legacy rotation operations before the mempool and says to update", async () => {
  let forwarded = 0;
  const upstream = http.createServer((req, res) => {
    forwarded += 1;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }));
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const proxy = createProxyServer({ upstreamHost: "127.0.0.1", upstreamPort: upstream.address().port });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const hex = (n) => "0x" + n.toString(16);
  const post = async (op) => {
    const r = await fetch("http://127.0.0.1:" + proxy.address().port + "/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendUserOperation", params: [op, ep] })
    });
    return r.json();
  };
  try {
    const propose = await post({
      sender: "0x" + "33".repeat(20), nonce: "0x0", signature: "0x", callData: proposeData,
      verificationGasLimit: hex(400000), callGasLimit: hex(100000), preVerificationGas: hex(70000)
    });
    const cancel = await post({
      sender: "0x" + "33".repeat(20), nonce: "0x0", signature: "0x", callData: "0x44100591",
      verificationGasLimit: hex(320000), callGasLimit: hex(60000), preVerificationGas: hex(60000)
    });
    assert.equal(forwarded, 0);
    assert.equal(propose.error?.code, -32602);
    assert.equal(cancel.error?.code, -32602);
    assert.match(propose.error.message, /Update to PQ Wallet v1\.2\.1/);
    assert.match(cancel.error.message, /Update to PQ Wallet v1\.2\.1/);
  } finally {
    proxy.close();
    upstream.close();
  }
});
