// Deploys to QMS Testnet 2 and sends live LMS-signed UserOperations through EntryPoint v0.7.
// Idempotent: addresses already recorded in deployments/qms-testnet.json are reused.
// Reads DEPLOYER_PRIVATE_KEY from the project .env; never prints it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, parseEther, parseEventLogs,
  toHex, concat, type Abi, type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { LmsKeystore } from "../src/keystore.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const env = Object.fromEntries(
  readFileSync(process.env.LIVE_ENV_FILE ?? join(root, ".env"), "utf8").split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
);
const RPC = env.QMS_RPC_URL || "https://rpc.testnet.qms.finance";
const qms = defineChain({
  id: Number(env.QMS_CHAIN_ID || 19480), name: "QMS Testnet", nativeCurrency: { name: "QMS", symbol: "QMS", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } }, blockExplorers: { default: { name: "QMSScan", url: "https://testnet.qmsscan.io" } },
});
const deployer = privateKeyToAccount(env.DEPLOYER_PRIVATE_KEY as Hex);
delete env.DEPLOYER_PRIVATE_KEY;
const pub = createPublicClient({ chain: qms, transport: http(RPC) });
const wallet = createWalletClient({ chain: qms, account: deployer, transport: http(RPC) });

const art = (file: string, name: string) => JSON.parse(readFileSync(join(root, "out", file, `${name}.json`), "utf8"));
const EP = art("EntryPoint.sol", "EntryPoint"), Account = art("PQAccount.sol", "PQAccount");
const Factory = art("PQAccountFactory.sol", "PQAccountFactory"), Harness = art("LMSVerifierHarness.sol", "LMSVerifierHarness");

const CREATE2_DEPLOYER = "0x4e59b44847b379578588920cA78FbF26c0B4956C" as Address;
const EP_CANONICAL = "0x0000000071727De22E5E9d8BAf0edAc6f37da032" as Address;
const EP_SALT = "0x90d8084deab30c2a37c45e8d47f49f2f7965183cb6990a98943ef94940681de3" as Hex;
const EP_INITCODE = readFileSync(join(root, "deployments", "canonical", "entrypoint-v0.7.initcode.hex"), "utf8").trim() as Hex;

const outPath = join(root, "deployments", process.env.LIVE_OUT ?? "qms-testnet.json");
const out: any = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : { chainId: 19480, contracts: {}, userOps: [] };
const save = () => writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n");
const tx = (h: Hex) => `https://testnet.qmsscan.io/tx/${h}`;
const log = (...a: unknown[]) => console.log(...a);

async function receipt(hash: Hex) {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`tx failed: ${hash}`);
  return r;
}

async function deploy(name: string, a: { abi: Abi; bytecode: { object: Hex } }, args: unknown[]) {
  if (out.contracts[name]?.address && (await pub.getCode({ address: out.contracts[name].address }))) return out.contracts[name].address as Address;
  const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args });
  const r = await receipt(hash);
  out.contracts[name] = { address: r.contractAddress, tx: hash, gasUsed: Number(r.gasUsed) };
  save();
  log(`deployed ${name} at ${r.contractAddress} (gas ${r.gasUsed})`);
  return r.contractAddress as Address;
}

log(`deployer ${deployer.address}, balance ${(await pub.getBalance({ address: deployer.address })) / 10n ** 12n} µQMS`);

// 1. EntryPoint v0.7 at its canonical address via the deterministic CREATE2 deployer
if (!(await pub.getCode({ address: EP_CANONICAL }))) {
  const hash = await wallet.sendTransaction({ to: CREATE2_DEPLOYER, data: concat([EP_SALT, EP_INITCODE]), gas: 6_000_000n });
  const r = await receipt(hash);
  out.contracts.EntryPoint = { address: EP_CANONICAL, tx: hash, gasUsed: Number(r.gasUsed), via: "CREATE2 deployer, canonical salt and init code" };
  save();
  log(`deployed EntryPoint v0.7 at ${EP_CANONICAL} (gas ${r.gasUsed})`);
}
if (!(await pub.getCode({ address: EP_CANONICAL }))) throw new Error("EntryPoint missing at canonical address");
out.contracts.EntryPoint ??= { address: EP_CANONICAL, note: "already deployed" };

// 2. Verifier harness and account factory
const harness = await deploy("LMSVerifierHarness", Harness, []);
const factory = await deploy("PQAccountFactory", Factory, [EP_CANONICAL]);

// 3. Dedicated testnet LMS key (gitignored keystore)
const keyDir = join(root, "signer", "keys", process.env.LIVE_KEY ?? "qms-testnet");
const ks = existsSync(join(keyDir, "key.json")) ? LmsKeystore.open(keyDir) : LmsKeystore.generate(keyDir);
if (ks.testOnly) throw new Error("refusing to use a test-only key on testnet");
const I = toHex(ks.publicKey.I), ROOT = toHex(ks.publicKey.root);
const SALT = 0n;
const account = (await pub.readContract({ address: factory, abi: Factory.abi, functionName: "getAddress", args: [I, ROOT, SALT] })) as Address;
out.lmsPublicKey = { I, root: ROOT, publicKey: toHex(ks.publicKeyBytes) };
out.contracts.PQAccount = { ...(out.contracts.PQAccount ?? {}), address: account, factory, salt: SALT.toString() };
save();
log(`PQAccount (counterfactual) ${account}`);

// 4. Fund EntryPoint deposit and a little account balance
const deposit = (await pub.readContract({ address: EP_CANONICAL, abi: EP.abi, functionName: "balanceOf", args: [account] })) as bigint;
if (deposit < parseEther("0.01")) {
  const hash = await wallet.writeContract({ address: EP_CANONICAL, abi: EP.abi, functionName: "depositTo", args: [account], value: parseEther("0.02") });
  await receipt(hash);
  out.funding = { ...(out.funding ?? {}), depositTx: hash, deposit: "0.02" };
  save();
  log(`deposited 0.02 QMS for ${account}`);
}
if ((await pub.getBalance({ address: account })) < parseEther("0.004")) {
  const hash = await wallet.sendTransaction({ to: account, value: parseEther("0.01") });
  await receipt(hash);
  out.funding = { ...(out.funding ?? {}), balanceTx: hash, balance: "0.01" };
  save();
  log(`sent 0.01 QMS to ${account}`);
}

// 5. Live UserOperations
const pad = (x: bigint) => toHex(x, { size: 32 });
type Op = { sender: Address; nonce: bigint; initCode: Hex; callData: Hex; accountGasLimits: Hex; preVerificationGas: bigint; gasFees: Hex; paymasterAndData: Hex; signature: Hex };
const fees = pad((100_000_000n << 128n) | 1_000_000_000n); // priority 0.1 gwei, max 1 gwei
const exec = (to: Address, value: bigint, data: Hex = "0x") => encodeFunctionData({ abi: Account.abi, functionName: "execute", args: [to, value, data] });
const batch = (to: Address[], value: bigint[], data: Hex[]) => encodeFunctionData({ abi: Account.abi, functionName: "executeBatch", args: [to, value, data] });
const initCode = () => concat([factory, encodeFunctionData({ abi: Factory.abi, functionName: "createAccount", args: [I, ROOT, SALT] })]);

async function build(label: string, callData: Hex, deployNow: boolean): Promise<{ op: Op; q: number; hash: Hex }> {
  const q = ks.reserve();
  const op: Op = {
    sender: account, nonce: BigInt(q) << 64n, initCode: deployNow ? initCode() : "0x", callData,
    accountGasLimits: pad(((deployNow ? 1_500_000n : 300_000n) << 128n) | 100_000n),
    preVerificationGas: 80_000n, gasFees: fees, paymasterAndData: "0x", signature: "0x",
  };
  const hash = (await pub.readContract({ address: EP_CANONICAL, abi: EP.abi, functionName: "getUserOpHash", args: [op] })) as Hex;
  op.signature = toHex(ks.sign(q, Buffer.from(hash.slice(2), "hex"), 256));
  log(`${label}: leaf ${q}`);
  return { op, q, hash };
}

async function send(label: string, callData: Hex) {
  const deployNow = !(await pub.getCode({ address: account }));
  const { op, q, hash } = await build(label, callData, deployNow);
  await pub.simulateContract({ address: EP_CANONICAL, abi: EP.abi, functionName: "handleOps", args: [[op], deployer.address], account: deployer });
  const txh = await wallet.writeContract({ address: EP_CANONICAL, abi: EP.abi, functionName: "handleOps", args: [[op], deployer.address], gas: deployNow ? 3_000_000n : 800_000n });
  const r = await receipt(txh);
  const ev = parseEventLogs({ abi: EP.abi, logs: r.logs, eventName: "UserOperationEvent" })[0] as any;
  if (!ev?.args.success) throw new Error(`${label}: userOp did not succeed`);
  const verifyGas = await pub.estimateGas({ to: harness, data: encodeFunctionData({ abi: Harness.abi, functionName: "verify", args: [I, ROOT, hash, op.signature] }), account: deployer.address });
  const rec = {
    label, leaf: q, nonce: toHex(op.nonce), userOpHash: hash, tx: txh, block: Number(r.blockNumber), deployedAccount: deployNow,
    receiptGasUsed: Number(r.gasUsed), userOpActualGasUsed: Number(ev.args.actualGasUsed), actualGasCostWei: ev.args.actualGasCost.toString(),
    harnessVerifyEstimateGas: Number(verifyGas),
  };
  out.userOps.push(rec);
  if (deployNow) out.contracts.PQAccount.deployTx = txh;
  save();
  log(`${label}: ${tx(txh)} receipt gas ${r.gasUsed}, userOp actualGasUsed ${ev.args.actualGasUsed}`);
  return { op, q };
}

if (out.userOps.length < 3) {
  await send("1 deploy account + transfer 0.001 QMS", exec(deployer.address, parseEther("0.001")));
  const second = await send("2 no-op call", exec(deployer.address, 0n));
  await send("3 batch: transfer 0.0005 QMS + no-op", batch([deployer.address, deployer.address], [parseEther("0.0005"), 0n], ["0x", "0x"]));

  // 6. Reuse checks (no gas spent)
  const checks: Record<string, string> = {};
  try {
    await pub.simulateContract({ address: EP_CANONICAL, abi: EP.abi, functionName: "handleOps", args: [[second.op], deployer.address], account: deployer });
    checks.replaySameOp = "UNEXPECTED: accepted";
  } catch (e: any) { checks.replaySameOp = /AA25/.test(String(e?.message)) ? "rejected on-chain (eth_call): AA25 invalid account nonce" : `rejected: ${String(e?.shortMessage ?? e)}`; }
  const bumped = { ...second.op, nonce: second.op.nonce | 1n };
  try {
    await pub.simulateContract({ address: EP_CANONICAL, abi: EP.abi, functionName: "handleOps", args: [[bumped], deployer.address], account: deployer });
    checks.sameLeafBumpedSequence = "UNEXPECTED: accepted";
  } catch (e: any) { checks.sameLeafBumpedSequence = /AA2[45]/.test(String(e?.message)) ? `rejected on-chain (eth_call): ${String(e.message).match(/AA2[45][^"\n)]*/)?.[0]}` : `rejected: ${String(e?.shortMessage ?? e)}`; }
  try { ks.sign(second.q, Buffer.alloc(32, 0xab)); checks.signerReuse = "UNEXPECTED: signed"; }
  catch (e: any) { checks.signerReuse = `signer refused: ${e.message}`; }
  out.reuseChecks = checks;
  save();
  log("reuse checks:", JSON.stringify(checks));
}

const n = (await pub.readContract({ address: account, abi: Account.abi, functionName: "keyEpoch" })) as bigint;
out.state = {
  keyEpoch: Number(n), leavesUsed: ks.status().next,
  accountBalanceWei: (await pub.getBalance({ address: account })).toString(),
  depositWei: ((await pub.readContract({ address: EP_CANONICAL, abi: EP.abi, functionName: "balanceOf", args: [account] })) as bigint).toString(),
  deployerBalanceWei: (await pub.getBalance({ address: deployer.address })).toString(),
};
save();
log("state:", JSON.stringify(out.state));
