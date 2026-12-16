// Live check on QMS Testnet 2 (Node only, not part of the library):
//   QMS_ENV_FILE=<path to the repo .env> node scripts/live-check.ts
// Creates a throwaway vault + account in .live/<stamp>/ (random passphrase, never printed or stored), funds the
// counterfactual address from the testnet deployer, sends a deploy+transfer UserOp and a no-op UserOp through the
// local bundler, verifies each receipt independently against the public RPC, then sweeps the rest back.
// Never touches signer/keys/. Prints only public data (addresses, hashes, gas).
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, decodeEventLog, defineChain, formatEther, getAddress, http, parseAbiItem, parseEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DEFAULT_BUNDLER_URL, DEFAULT_RPC_URL, ENTRYPOINT_V07, RpcBundlerClient, RpcChainReader, WalletCore, type StorageAdapter } from "../src/index.ts";

class FileStorage implements StorageAdapter {
  private data: Record<string, string>;
  private readonly path: string;
  constructor(path: string) { this.path = path; this.data = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}; }
  async get(k: string) { return this.data[k] ?? null; }
  async set(k: string, v: string) { this.data[k] = v; this.flush(); }
  async remove(k: string) { delete this.data[k]; this.flush(); }
  private flush() { const tmp = this.path + ".tmp"; writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 }); renameSync(tmp, this.path); }
}

const here = dirname(fileURLToPath(import.meta.url));
const envFile = process.env.QMS_ENV_FILE;
if (!envFile) throw new Error("set QMS_ENV_FILE to the repo's .env (testnet deployer key)");
const env = Object.fromEntries(readFileSync(envFile, "utf8").split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const rpcUrl = env.QMS_RPC_URL || DEFAULT_RPC_URL;
const chain = defineChain({ id: 19480, name: "QMS Testnet 2", nativeCurrency: { name: "QMS", symbol: "QMS", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
const pub = createPublicClient({ chain, transport: http(rpcUrl) });
if ((await pub.getChainId()) !== 19480) throw new Error("not QMS Testnet 2");
const deployer = privateKeyToAccount(env.DEPLOYER_PRIVATE_KEY as Hex);
const wallet = createWalletClient({ chain, account: deployer, transport: http(rpcUrl) });

const bundler = new RpcBundlerClient(process.env.BUNDLER_URL ?? DEFAULT_BUNDLER_URL);
if (!(await bundler.supportedEntryPoints()).includes(getAddress(ENTRYPOINT_V07))) throw new Error("bundler does not serve EntryPoint v0.7");

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = join(here, "..", ".live", stamp);
mkdirSync(dir, { recursive: true });
const pass = "live-" + Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url") + "-Qx7";
const core = new WalletCore({ storage: new FileStorage(join(dir, "storage.json")), chain: new RpcChainReader(rpcUrl), bundler });
await core.createVault(pass);
const dailyLimit = parseEther("0.01");
const acct = await core.createAccount("live-check", { dailyLimitWei: dailyLimit });
const k0 = (core as any).s.data.accounts[0].keys[0];
console.log(JSON.stringify({ step: "account", address: acct.address, factoryAgrees: (await new RpcChainReader(rpcUrl).factoryAddress(k0.I, k0.root, dailyLimit, 0n)) === acct.address }));

const fund = parseEther("0.005");
const fundTx = await wallet.sendTransaction({ to: acct.address, value: fund });
await pub.waitForTransactionReceipt({ hash: fundTx });
console.log(JSON.stringify({ step: "funded", tx: fundTx, amount: formatEther(fund) }));
// PQAccountV2 deployment (~3.7M gas) is above the local bundler's 3M per-UserOp cap, so deploy through the
// permissionless factory call first; the address commits to the key and limit, so this cannot be front-run.
const dep = core.deploymentCall(acct.id);
const depTx = await wallet.sendTransaction({ to: dep.to, data: dep.data });
const depRcpt = await pub.waitForTransactionReceipt({ hash: depTx });
console.log(JSON.stringify({ step: "deployed via factory", tx: depTx, gasUsed: Number(depRcpt.gasUsed), status: depRcpt.status }));

const UOE = parseAbiItem("event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)");

async function verify(label: string, r: Awaited<ReturnType<WalletCore["buildAndSend"]>>) {
  if (r.status !== "included" || !r.txHash) throw new Error(label + ": not included (" + r.status + ")");
  const rcpt = await pub.getTransactionReceipt({ hash: r.txHash });
  const ev = rcpt.logs.filter((l) => getAddress(l.address) === getAddress(ENTRYPOINT_V07)).map((l) => { try { return decodeEventLog({ abi: [UOE], data: l.data, topics: l.topics }); } catch { return null; } })
    .find((e) => e && (e.args as any).userOpHash.toLowerCase() === r.userOpHash);
  if (!ev) throw new Error(label + ": no UserOperationEvent for this userOpHash in the tx");
  const a = ev.args as any;
  const leafNonceOk = a.nonce === ((BigInt(r.epoch) << 32n) | BigInt(r.leaf)) << 64n;
  const out = {
    step: label, userOpHash: r.userOpHash, tx: r.txHash, block: Number(rcpt.blockNumber), txStatus: rcpt.status, opSuccess: a.success,
    sender: a.sender, leaf: r.leaf, leafNonceOk, receiptGasUsed: Number(rcpt.gasUsed), opActualGasUsed: Number(a.actualGasUsed), actualGasCostWei: a.actualGasCost.toString(),
    deployedAccount: r.deployedAccount,
  };
  if (rcpt.status !== "success" || !a.success || getAddress(a.sender) !== acct.address || !leafNonceOk) throw new Error(label + ": verification failed " + JSON.stringify(out));
  console.log(JSON.stringify(out));
  return out;
}

const results: unknown[] = [];
const quote = await core.estimate({ accountId: acct.id, to: deployer.address, valueWei: parseEther("0.0001") });
console.log(JSON.stringify({ step: "estimate", verificationGasLimit: quote.verificationGasLimit.toString(), totalGas: quote.totalGas.toString(), maxCostWei: quote.maxCostWei.toString() }));
results.push(await verify("transfer", await core.buildAndSend({ accountId: acct.id, to: deployer.address, valueWei: parseEther("0.0001") })));
const st = await new RpcChainReader(rpcUrl).accountState(acct.address);
const key = (core as any).s.data.accounts[0].keys[0];
console.log(JSON.stringify({ step: "on-chain key", deployed: st.deployed, epoch: Number(st.epoch), rootMatches: st.root === key.root, IMatches: st.I === key.I }));
results.push(await verify("no-op", await core.buildAndSend({ accountId: acct.id, to: acct.address, valueWei: 0n })));
const used = await new RpcChainReader(rpcUrl).leafUsage(acct.address, 0n, [0, 1, 2]);
console.log(JSON.stringify({ step: "leaf usage on chain", leaf0: used[0], leaf1: used[1], leaf2: used[2], local: await core.getLeafStatus(acct.id) }));

const bal = await pub.getBalance({ address: acct.address });
const room = (await new RpcChainReader(rpcUrl).spendRoom(acct.address, deployer.address)).remainingToday;
const want = bal - parseEther("0.001");
const sweep = want < room ? want : room;
if (sweep > 0n) results.push(await verify("sweep back", await core.buildAndSend({ accountId: acct.id, to: deployer.address, valueWei: sweep })));
console.log(JSON.stringify({ step: "done", accountBalance: formatEther(await pub.getBalance({ address: acct.address })) }));
writeFileSync(join(dir, "result.json"), JSON.stringify({ account: acct.address, results }, null, 2));
core.lock();
