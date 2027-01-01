#!/usr/bin/env node
/**
 * Prepares the PQAccountV2.4 factory deploy on QMS Testnet 2 (chain 19480).
 * This file is not run as part of the Phase B pull request. Deploy happens later, after review and merge.
 *
 * Refuses any chain id other than 19480.
 * Signs only as the testnet deployer 0x0Ec6C2c51f6C6379e1766Ce70ab5084b995369e8.
 * Never signs as 0x2e664242BFcA7e86D9eC566d66b5240480e5b22D.
 * Writes deployments/v2_4-factory.json after a successful deploy.
 *
 * Usage (after review): DEPLOYER_PRIVATE_KEY=... node scripts/deploy-v24-factory.mjs
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, defineChain, http, getAddress, getContractAddress, keccak256, parseTransaction, encodeDeployData, recoverTransactionAddress } from "../packages/wallet-core/node_modules/viem/_esm/index.js";
import { privateKeyToAccount } from "../packages/wallet-core/node_modules/viem/_esm/accounts/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHAIN_ID = 19480;
const RPC = process.env.QMS_RPC_URL ?? "https://rpc.testnet.qms.finance";
const DEPLOYER = getAddress("0x0Ec6C2c51f6C6379e1766Ce70ab5084b995369e8");
const FORBIDDEN = getAddress("0x2e664242BFcA7e86D9eC566d66b5240480e5b22D");
const ENTRYPOINT = getAddress("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
function loopbackRpc() {
  try {
    const url = new URL(RPC);
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  } catch {
    return false;
  }
}

function recordDir() {
  // Tests point the record at a temp directory. The override is ignored unless the RPC is loopback, so a
  // testnet run always writes the reviewed deployments path.
  if (loopbackRpc() && process.env.DEPLOY_RECORD_DIR) return process.env.DEPLOY_RECORD_DIR;
  return join(ROOT, "deployments");
}

function outPath() { return join(recordDir(), "v2_4-factory.json"); }
function pendingPath() { return join(recordDir(), "v2_4-factory.pending.json"); }

export function refuseDeploy(opts) {
  if (opts.chainId !== CHAIN_ID) throw new Error("refusing deploy: chain id must be 19480");
  const from = getAddress(opts.from);
  if (from === FORBIDDEN) throw new Error("refusing deploy: this wallet must never sign");
  if (from !== DEPLOYER) throw new Error("refusing deploy: only the testnet deployer account may deploy the v2.4 factory");
}

const FACTORY_BYTECODE_HASH = "0xec15f637cb24385744cc28464c06623f9d7435d28fb65824d0b5ed1dee3dedf8";
const FACTORY_READ_ABI = [
  { type: "function", name: "ACCOUNT_VERSION", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "entryPoint", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
];

function durableWrite(file, value, flag) {
  const fd = openSync(file, flag);
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function guardTransaction(serialized, expectedFactory) {
  const tx = parseTransaction(serialized);
  if (tx.chainId !== CHAIN_ID) throw new Error("refusing deploy: signed transaction has the wrong chain id");
  if (tx.to) throw new Error("refusing deploy: only contract creation is allowed");
  if ((tx.value ?? 0n) !== 0n) throw new Error("refusing deploy: deployment must not send funds");
  if (getAddress(expectedFactory) === FORBIDDEN || (tx.data ?? "").toLowerCase().includes(FORBIDDEN.slice(2).toLowerCase())) {
    throw new Error("refusing deploy: transaction touches the protected wallet");
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== "--dry-run") || args.length > 1) throw new Error("usage: node scripts/deploy-v24-factory.mjs [--dry-run]");
  const dryRun = args[0] === "--dry-run";
  const key = process.env.DEPLOYER_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("set DEPLOYER_PRIVATE_KEY to the testnet deployer key");
  const account = privateKeyToAccount(key);
  const chain = defineChain({
    id: CHAIN_ID,
    name: "QMS Testnet 2",
    nativeCurrency: { name: "QMS", symbol: "QMS", decimals: 18 },
    rpcUrls: { default: { http: [RPC] } },
  });
  const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 0 }) });
  const chainId = await pub.getChainId();
  const testDeployer = loopbackRpc() && process.env.DEPLOY_TEST_DEPLOYER ? getAddress(process.env.DEPLOY_TEST_DEPLOYER) : null;
  if (testDeployer && account.address === testDeployer) {
    if (chainId !== CHAIN_ID) throw new Error("refusing deploy: chain id must be 19480");
    if (account.address === FORBIDDEN) throw new Error("refusing deploy: this wallet must never sign");
  } else {
    refuseDeploy({ chainId, from: account.address });
  }

  const OUT = outPath();
  const PENDING = pendingPath();
  if (existsSync(OUT)) throw new Error("refusing deploy: " + OUT + " already exists; reuse the recorded factory");
  if (existsSync(PENDING)) throw new Error("refusing deploy: an earlier deployment is recorded in " + PENDING + "; inspect that transaction before doing anything else");

  const art = JSON.parse(readFileSync(join(ROOT, "out", "PQAccountV2Factory.sol", "PQAccountV2Factory.json"), "utf8"));
  if (keccak256(art.bytecode.object) !== FACTORY_BYTECODE_HASH) throw new Error("refusing deploy: factory bytecode does not match the reviewed v2.4 build");
  const wallet = createWalletClient({ account, chain, transport: http(RPC, { retryCount: 0 }) });
  const request = await wallet.prepareTransactionRequest({
    account,
    chain,
    data: encodeDeployData({ abi: art.abi, bytecode: art.bytecode.object, args: [ENTRYPOINT] }),
    value: 0n,
  });
  const factory = getContractAddress({ from: account.address, nonce: BigInt(request.nonce) });
  const existingCode = await pub.getCode({ address: factory });
  if (existingCode && existingCode !== "0x") throw new Error("refusing deploy: the expected factory address already has code");
  if (dryRun) {
    console.log(JSON.stringify({ dryRun: true, chainId, deployer: account.address, factory, nonce: request.nonce }, null, 2));
    return;
  }
  const serialized = await wallet.signTransaction(request);
  guardTransaction(serialized, factory);
  {
    const signedFrom = await recoverTransactionAddress({ serializedTransaction: serialized });
    const signedChain = await pub.getChainId();
    if (testDeployer && signedFrom === testDeployer) {
      if (signedChain !== CHAIN_ID) throw new Error("refusing deploy: chain id must be 19480");
    } else {
      refuseDeploy({ chainId: signedChain, from: signedFrom });
    }
  }
  const hash = keccak256(serialized);

  // Exclusive, durable marker before broadcasting. Keep it if anything fails afterwards.
  durableWrite(PENDING, { chainId: CHAIN_ID, deployer: account.address, factory, nonce: request.nonce, tx: hash }, "wx");
  const sent = await pub.sendRawTransaction({ serializedTransaction: serialized });
  if (sent.toLowerCase() !== hash.toLowerCase()) throw new Error("RPC returned a different transaction hash; inspect " + PENDING);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("factory deploy reverted; inspect " + PENDING);
  if (!receipt.contractAddress || getAddress(receipt.contractAddress) !== getAddress(factory)) {
    throw new Error("factory deploy returned an unexpected contract address; inspect " + PENDING);
  }
  const code = await pub.getCode({ address: factory });
  if (!code || code === "0x") throw new Error("factory code is missing after deployment; inspect " + PENDING);
  const [version, entryPoint] = await Promise.all([
    pub.readContract({ address: factory, abi: FACTORY_READ_ABI, functionName: "ACCOUNT_VERSION" }),
    pub.readContract({ address: factory, abi: FACTORY_READ_ABI, functionName: "entryPoint" }),
  ]);
  if (version !== "2.4" || getAddress(entryPoint) !== ENTRYPOINT) throw new Error("deployed factory has the wrong version or EntryPoint");
  const record = {
    chainId: CHAIN_ID,
    factory: receipt.contractAddress,
    deployer: account.address,
    tx: hash,
    block: Number(receipt.blockNumber),
    entryPoint: ENTRYPOINT,
    accountVersion: "2.4",
    creationCodeFile: "deployments/v2_4-pqaccount-creation-code.json",
    factoryRuntimeCodeHash: keccak256(code),
  };
  durableWrite(OUT, record, "wx");
  // The success record is the no-rerun guard. Drop the pending marker so a later inspect does not look unfinished.
  if (existsSync(PENDING)) unlinkSync(PENDING);
  console.log("wrote", OUT);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
