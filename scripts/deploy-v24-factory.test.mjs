import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { refuseDeploy } from "./deploy-v24-factory.mjs";

const DEPLOYER = "0x0Ec6C2c51f6C6379e1766Ce70ab5084b995369e8";
const OLD_DEPLOYER = "0xf20070114B7aE0CbCe976a07924e746200d6492f";
const SCRIPT = fileURLToPath(new URL("./deploy-v24-factory.mjs", import.meta.url));
// Anvil's first default account. Used only against a loopback RPC in these tests.
const TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const TEST_DEPLOYER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
// Anvil's second default account. A random key that is not the allowlisted deployer.
const RANDOM_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const RANDOM_DEPLOYER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

describe("v2.4 factory deploy guards", () => {
  it("refuses any chain other than 19480", () => {
    assert.throws(() => refuseDeploy({ chainId: 1, from: DEPLOYER }), /chain id must be 19480/);
  });
  it("refuses the protected wallet", () => {
    assert.throws(() => refuseDeploy({ chainId: 19480, from: "0x2e664242BFcA7e86D9eC566d66b5240480e5b22D" }), /must never sign/);
  });
  it("refuses any account other than the deployer", () => {
    assert.throws(() => refuseDeploy({ chainId: 19480, from: "0x00000000000000000000000000000000000000aa" }), /only the testnet deployer/);
  });
  it("refuses the previous deployer address", () => {
    assert.throws(() => refuseDeploy({ chainId: 19480, from: OLD_DEPLOYER }), /only the testnet deployer/);
  });
  it("accepts the deployer on chain 19480", () => {
    refuseDeploy({ chainId: 19480, from: DEPLOYER });
  });
});

it("the command refuses unknown arguments such as a misspelled dry run", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--dryrun"], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage: node scripts\/deploy-v24-factory\.mjs/);
});

async function rpcCall(url, method, params = []) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return res.json();
}

function waitFor(url, tries = 50) {
  return new Promise((resolve, reject) => {
    const tick = async (left) => {
      try {
        const body = await rpcCall(url, "eth_chainId");
        if (body.result) return resolve();
      } catch {}
      if (left <= 0) return reject(new Error("anvil did not start"));
      setTimeout(() => tick(left - 1), 100);
    };
    tick(tries);
  });
}

describe("v2.4 factory deploy script path", () => {
  let anvil;
  const port = 18545;
  const rpc = "http://127.0.0.1:" + port;

  before(async () => {
    anvil = spawn("anvil", ["--port", String(port), "--chain-id", "19480", "--silent"], { stdio: "ignore" });
    await waitFor(rpc);
  });

  after(() => {
    if (anvil) anvil.kill("SIGTERM");
  });

  function run(args, recordDir, rpcUrl = rpc) {
    // Async spawn: a same-process RPC proxy cannot answer while spawnSync blocks the event loop.
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], {
        env: {
          PATH: process.env.PATH,
          QMS_RPC_URL: rpcUrl,
          DEPLOYER_PRIVATE_KEY: TEST_KEY,
          DEPLOY_TEST_DEPLOYER: TEST_DEPLOYER,
          DEPLOY_RECORD_DIR: recordDir,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  }

  it("dry-run prepares the factory and never signs or writes a record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v24-dry-"));
    try {
      const before = await rpcCall(rpc, "eth_getTransactionCount", [TEST_DEPLOYER, "latest"]);
      const r = await run(["--dry-run"], dir);
      assert.equal(r.status, 0, r.stderr);
      const body = JSON.parse(r.stdout);
      assert.equal(body.dryRun, true);
      assert.equal(body.deployer.toLowerCase(), TEST_DEPLOYER.toLowerCase());
      assert.equal(existsSync(join(dir, "v2_4-factory.json")), false);
      assert.equal(existsSync(join(dir, "v2_4-factory.pending.json")), false);
      const afterNonce = await rpcCall(rpc, "eth_getTransactionCount", [TEST_DEPLOYER, "latest"]);
      assert.equal(afterNonce.result, before.result);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a successful deploy records the factory once, and a rerun does not deploy again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v24-ok-"));
    try {
      const first = await run([], dir);
      assert.equal(first.status, 0, first.stderr + first.stdout);
      const record = JSON.parse(readFileSync(join(dir, "v2_4-factory.json"), "utf8"));
      assert.equal(record.accountVersion, "2.4");
      assert.equal(record.chainId, 19480);
      assert.equal(existsSync(join(dir, "v2_4-factory.pending.json")), false);
      const nonceBefore = await rpcCall(rpc, "eth_getTransactionCount", [TEST_DEPLOYER, "latest"]);
      const second = await run([], dir);
      assert.equal(second.status, 1);
      assert.match(second.stderr, /already exists/);
      const nonceAfter = await rpcCall(rpc, "eth_getTransactionCount", [TEST_DEPLOYER, "latest"]);
      assert.equal(nonceAfter.result, nonceBefore.result);
      const kept = JSON.parse(readFileSync(join(dir, "v2_4-factory.json"), "utf8"));
      assert.equal(kept.factory, record.factory);
      assert.equal(kept.tx, record.tx);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a random key before signing when the loopback override is absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v24-random-"));
    try {
      const before = await rpcCall(rpc, "eth_getTransactionCount", [RANDOM_DEPLOYER, "latest"]);
      const r = await new Promise((resolve) => {
        const child = spawn(process.execPath, [SCRIPT, "--dry-run"], {
          env: { PATH: process.env.PATH, QMS_RPC_URL: rpc, DEPLOYER_PRIVATE_KEY: RANDOM_KEY, DEPLOY_RECORD_DIR: dir },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d; });
        child.stderr.on("data", (d) => { stderr += d; });
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /only the testnet deployer/);
      assert.equal(existsSync(join(dir, "v2_4-factory.json")), false);
      assert.equal(existsSync(join(dir, "v2_4-factory.pending.json")), false);
      const afterNonce = await rpcCall(rpc, "eth_getTransactionCount", [RANDOM_DEPLOYER, "latest"]);
      assert.equal(afterNonce.result, before.result);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a non-loopback RPC cannot override the deployer allowlist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v24-override-"));
    const proxyPort = 18547;
    const host = "172.30.0.2";
    const proxyUrl = "http://" + host + ":" + proxyPort;
    const proxy = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString("utf8");
      let id = 1;
      let method = "";
      try { const parsed = JSON.parse(body); id = parsed.id; method = parsed.method; } catch {}
      const result = method === "eth_chainId" ? "0x4c18" : "0x0";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
    await new Promise((resolve) => proxy.listen(proxyPort, "0.0.0.0", resolve));
    try {
      const r = await new Promise((resolve) => {
        const child = spawn(process.execPath, [SCRIPT, "--dry-run"], {
          env: {
            PATH: process.env.PATH,
            QMS_RPC_URL: proxyUrl,
            DEPLOYER_PRIVATE_KEY: TEST_KEY,
            DEPLOY_TEST_DEPLOYER: TEST_DEPLOYER,
            DEPLOY_RECORD_DIR: dir,
          },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d; });
        child.stderr.on("data", (d) => { stderr += d; });
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /only the testnet deployer/);
      assert.equal(existsSync(join(dir, "v2_4-factory.json")), false);
    } finally {
      proxy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a reverted receipt is not recorded as a factory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v24-revert-"));
    const proxyPort = 18546;
    const proxyUrl = "http://127.0.0.1:" + proxyPort;
    const proxy = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString("utf8");
      const upstream = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body });
      let text = await upstream.text();
      try {
        const parsed = JSON.parse(body);
        const reply = JSON.parse(text);
        const calls = Array.isArray(parsed) ? parsed : [parsed];
        const replies = Array.isArray(reply) ? reply : [reply];
        for (let i = 0; i < calls.length; i++) {
          if (calls[i]?.method === "eth_getTransactionReceipt" && replies[i]?.result) replies[i].result.status = "0x0";
        }
        text = JSON.stringify(Array.isArray(reply) ? replies : replies[0]);
      } catch {}
      res.writeHead(200, { "content-type": "application/json" });
      res.end(text);
    });
    await new Promise((resolve) => proxy.listen(proxyPort, "127.0.0.1", resolve));
    try {
      const r = await run([], dir, proxyUrl);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /reverted/);
      assert.equal(existsSync(join(dir, "v2_4-factory.json")), false);
    } finally {
      proxy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
