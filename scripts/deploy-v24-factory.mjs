#!/usr/bin/env node
/**
 * Prepares the PQAccountV2.4 factory deploy on QMS Testnet 2 (chain 19480).
 * This file is not run as part of the Phase B pull request. Deploy happens later, after review and merge.
 *
 * Refuses any chain id other than 19480.
 * Signs only as the published testnet deployer.
 * Never signs as 0x2e664242BFcA7e86D9eC566d66b5240480e5b22D.
 * Writes deployments/v2_4-factory.json after a successful deploy.
 *
 * Usage (after review): DEPLOYER_PRIVATE_KEY=... node scripts/deploy-v24-factory.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, defineChain, http, getAddress } from "../packages/wallet-core/node_modules/viem/_esm/index.js";
import { privateKeyToAccount } from "../packages/wallet-core/node_modules/viem/_esm/accounts/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHAIN_ID = 19480;
const RPC = process.env.QMS_RPC_URL ?? "https://rpc.testnet.qms.finance";
const DEPLOYER = getAddress("0xf20070114B7aE0CbCe976a07924e746200d6492f");
const FORBIDDEN = getAddress("0x2e664242BFcA7e86D9eC566d66b5240480e5b22D");
const ENTRYPOINT = getAddress("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
const OUT = join(ROOT, "deployments", "v2_4-factory.json");

export function refuseDeploy(opts) {
  if (opts.chainId !== CHAIN_ID) throw new Error("refusing deploy: chain id must be 19480");
  const from = getAddress(opts.from);
  if (from === FORBIDDEN) throw new Error("refusing deploy: this wallet must never sign");
  if (from !== DEPLOYER) throw new Error("refusing deploy: only the testnet deployer account may deploy the v2.4 factory");
}

async function main() {
  const key = process.env.DEPLOYER_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("set DEPLOYER_PRIVATE_KEY to the testnet deployer key");
  const account = privateKeyToAccount(key);
  const chain = defineChain({
    id: CHAIN_ID,
    name: "QMS Testnet 2",
    nativeCurrency: { name: "QMS", symbol: "QMS", decimals: 18 },
    rpcUrls: { default: { http: [RPC] } },
  });
  const pub = createPublicClient({ chain, transport: http(RPC) });
  const chainId = await pub.getChainId();
  refuseDeploy({ chainId, from: account.address });

  const art = JSON.parse(readFileSync(join(ROOT, "out", "PQAccountV2Factory.sol", "PQAccountV2Factory.json"), "utf8"));
  const wallet = createWalletClient({ account, chain, transport: http(RPC) });
  const hash = await wallet.deployContract({
    abi: art.abi,
    bytecode: art.bytecode.object,
    args: [ENTRYPOINT],
  });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (!receipt.contractAddress) throw new Error("factory deploy did not return a contract address");
  const record = {
    chainId: CHAIN_ID,
    factory: receipt.contractAddress,
    deployer: account.address,
    tx: hash,
    block: Number(receipt.blockNumber),
    entryPoint: ENTRYPOINT,
    accountVersion: "2.4",
    creationCodeFile: "deployments/v2_4-pqaccount-creation-code.json",
  };
  writeFileSync(OUT, JSON.stringify(record, null, 2) + "\n");
  console.log("wrote", OUT);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
