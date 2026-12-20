// Deploys PQAccountV2Factory and one PQAccountV2 on QMS Testnet 2, funds it, and sends one LMS-signed UserOp
// through the local bundler. Idempotent: every step is recorded under V2_RECORD (default "v2_2") in the deployment
// file as soon as it lands, and a rerun skips what is already on chain. The account creation code embedded in the
// factory is written to deployments/<V2_RECORD>-pqaccount-creation-code.json and checked against the factory's
// own address prediction, so wallets can pin it.
// Reads DEPLOYER_PRIVATE_KEY from the environment file (LIVE_ENV_FILE, default ../.env); never prints it.
// Usage (from signer/): node scripts/v2-live.ts
//   V2_RECORD=v2_2 node scripts/v2-live.ts   (deprecated records v2 and v2_1 are refused)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  concat, createPublicClient, createWalletClient, defineChain, encodeAbiParameters, encodeFunctionData, formatEther,
  getAddress, getContractAddress, http, keccak256, pad, parseEther, toHex,
  type Abi, type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ENTRYPOINT, EXPLORER, ROOT_DIR } from "../src/aa.ts";
import { LmsKeystore } from "../src/keystore.ts";

const env = Object.fromEntries(
  readFileSync(process.env.LIVE_ENV_FILE ?? join(ROOT_DIR, ".env"), "utf8").split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
) as Record<string, string>;
const RPC = env.QMS_RPC_URL ?? "https://rpc.testnet.qms.finance";
const BUNDLER = process.env.BUNDLER_URL ?? "http://127.0.0.1:4337";
const DAILY_LIMIT = parseEther("0.05");
const FUND = parseEther(process.env.V2_FUND ?? "0.03");
const RECORD = process.env.V2_RECORD ?? "v2_2";
if (!/^v2(_\d+)?$/.test(RECORD)) throw new Error("V2_RECORD must look like v2_2");
// Only the pinned, non-deprecated deployment may be created or funded by this script.
const APPROVED_RECORD = "v2_2";
if (RECORD !== APPROVED_RECORD) throw new Error("V2_RECORD=" + RECORD + " is deprecated or not approved; use " + APPROVED_RECORD);
const KEY_NAME = process.env.V2_KEY ?? "qms-testnet-" + RECORD;
const SALT = 0n;
const VERIFICATION_GAS_LIMIT = 320_000n;
const OUT = join(ROOT_DIR, "deployments", "qms-testnet.json");

const chain = defineChain({ id: 19480, name: "QMS Testnet 2", nativeCurrency: { name: "QMS", symbol: "QMS", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const deployer = privateKeyToAccount(env.DEPLOYER_PRIVATE_KEY as Hex);
const wallet = createWalletClient({ chain, transport: http(RPC), account: deployer });

const artifact = (name: string) => JSON.parse(readFileSync(join(ROOT_DIR, "out", name + ".sol", name + ".json"), "utf8"));
const Factory = artifact("PQAccountV2Factory");
const Account = artifact("PQAccountV2");
const EP_ABI = [
  { type: "function", name: "getUserOpHash", stateMutability: "view", outputs: [{ type: "bytes32" }], inputs: [{ name: "userOp", type: "tuple", components: [
    { name: "sender", type: "address" }, { name: "nonce", type: "uint256" }, { name: "initCode", type: "bytes" }, { name: "callData", type: "bytes" },
    { name: "accountGasLimits", type: "bytes32" }, { name: "preVerificationGas", type: "uint256" }, { name: "gasFees", type: "bytes32" },
    { name: "paymasterAndData", type: "bytes" }, { name: "signature", type: "bytes" }] }] },
] as const satisfies Abi;

const doc = () => JSON.parse(readFileSync(OUT, "utf8"));
function save(patch: Record<string, unknown>) {
  const d = doc();
  d[RECORD] = { ...(d[RECORD] ?? {}), ...patch };
  writeFileSync(OUT, JSON.stringify(d, null, 2) + "\n");
}
const v2 = () => doc()[RECORD] ?? {};
if (doc_deprecated(RECORD)) throw new Error("deployment record " + RECORD + " is marked deprecated; use " + APPROVED_RECORD);
function doc_deprecated(record: string): boolean { return Boolean(doc()[record]?.deprecated); }
async function mined(hash: Hex) {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (r.status !== "success") throw new Error("transaction reverted: " + hash);
  return r;
}
async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(BUNDLER, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = (await res.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(method + ": " + j.error.message);
  return j.result as T;
}
const pack = (hi: bigint, lo: bigint) => toHex((hi << 128n) | lo, { size: 32 });
const read = (address: Address, functionName: string, args: unknown[] = []) => pub.readContract({ address, abi: Account.abi, functionName, args });

if ((await pub.getChainId()) !== 19480) throw new Error("not QMS Testnet 2");
const ks = LmsKeystore.open(join(ROOT_DIR, "signer", "keys", KEY_NAME));
if (ks.testOnly) throw new Error("refusing to use a test-only key");
const I = toHex(ks.publicKey.I);
const root = toHex(ks.publicKey.root);

// 1. factory
let factory = v2().factory?.address as Address | undefined;
if (!factory || (await pub.getCode({ address: factory })) === undefined) {
  const hash = await wallet.deployContract({ abi: Factory.abi, bytecode: Factory.bytecode.object, args: [ENTRYPOINT] });
  const r = await mined(hash);
  factory = getAddress(r.contractAddress!);
  save({ chainId: 19480, entryPoint: ENTRYPOINT, factory: { address: factory, tx: hash, block: Number(r.blockNumber), gasUsed: Number(r.gasUsed) } });
  console.log("factory", factory, EXPLORER + "/tx/" + hash);
}

// 2. account, predicted from the pinned creation code and cross-checked with the factory
const creationCode = Account.bytecode.object as Hex;
const codeFile = join("deployments", RECORD + "-pqaccount-creation-code.json");
const account = getAddress((await pub.readContract({ address: factory, abi: Factory.abi, functionName: "getAddress", args: [I, root, DAILY_LIMIT, SALT] })) as Address);
const ctorArgs = encodeAbiParameters([{ type: "address" }, { type: "bytes16" }, { type: "bytes32" }, { type: "uint128" }], [ENTRYPOINT, I, root, DAILY_LIMIT]);
const predicted = getContractAddress({ opcode: "CREATE2", from: factory, salt: pad(toHex(SALT), { size: 32 }), bytecode: concat([creationCode, ctorArgs]) });
if (getAddress(predicted) !== account) throw new Error("out/PQAccountV2.json creation code does not match the deployed factory; rebuild from the deployed commit");
if (!existsSync(join(ROOT_DIR, codeFile))) {
  writeFileSync(join(ROOT_DIR, codeFile), JSON.stringify({
    contract: "src/PQAccountV2.sol:PQAccountV2", factory, chainId: 19480, compiler: "solc 0.8.28, optimizer 1,000,000 runs, cancun",
    keccak256: keccak256(creationCode), creationCode,
  }, null, 2) + "\n");
  save({ accountCreationCode: { file: codeFile.replace(/\\/g, "/"), keccak256: keccak256(creationCode), checkedAgainstFactory: true } });
}
if ((await pub.getCode({ address: account })) === undefined) {
  const hash = await wallet.writeContract({ address: factory, abi: Factory.abi, functionName: "createAccount", args: [I, root, DAILY_LIMIT, SALT] });
  const r = await mined(hash);
  save({ account: { address: account, factory, salt: SALT.toString(), dailyLimitWei: DAILY_LIMIT.toString(), deployTx: hash, block: Number(r.blockNumber), gasUsed: Number(r.gasUsed) },
    lmsPublicKey: { I, root, publicKey: toHex(ks.publicKeyBytes) }, keyDir: "signer/keys/" + KEY_NAME + " (gitignored)" });
  console.log("account", account, EXPLORER + "/tx/" + hash);
}

// 3. funding
if ((await pub.getBalance({ address: account })) < parseEther("0.01")) {
  const hash = await wallet.sendTransaction({ to: account, value: FUND });
  await mined(hash);
  save({ funding: { tx: hash, amount: formatEther(FUND) } });
  console.log("funded", EXPLORER + "/tx/" + hash);
}

// 4. one UserOp through the bundler: transfer 0.001 QMS back to the deployer (counts against the daily limit)
if (!v2().userOps?.length || process.env.V2_SEND_AGAIN) {
  const value = parseEther("0.001");
  const callData = encodeFunctionData({ abi: Account.abi, functionName: "execute", args: [deployer.address, value, "0x"] });
  const q = ks.reserve();
  if (q >= 1008) throw new Error("normal leaves exhausted; rotate the key");
  const epoch = (await read(account, "keyEpoch")) as bigint;
  const nonce = (await read(account, "nonceFor", [epoch, BigInt(q)])) as bigint;
  const price = await rpc<{ standard: { maxFeePerGas: Hex; maxPriorityFeePerGas: Hex } }>("pimlico_getUserOperationGasPrice", []);
  const dummy = Buffer.alloc(2508, 0x5a);
  dummy.writeUInt32BE(q, 0); dummy.writeUInt32BE(3, 4); dummy.writeUInt32BE(6, 2184);
  const op = {
    sender: account, nonce: toHex(nonce), callData, callGasLimit: toHex(150_000n), verificationGasLimit: toHex(VERIFICATION_GAS_LIMIT),
    preVerificationGas: toHex(100_000n), maxFeePerGas: price.standard.maxFeePerGas, maxPriorityFeePerGas: price.standard.maxPriorityFeePerGas,
    signature: toHex(dummy),
  };
  const est = await rpc<{ callGasLimit: Hex; preVerificationGas: Hex }>("eth_estimateUserOperationGas", [op, ENTRYPOINT]);
  op.callGasLimit = toHex((BigInt(est.callGasLimit) * 12n) / 10n);
  op.preVerificationGas = toHex((BigInt(est.preVerificationGas) * 11n) / 10n);
  const packed = {
    sender: account, nonce, initCode: "0x" as Hex, callData, accountGasLimits: pack(VERIFICATION_GAS_LIMIT, BigInt(op.callGasLimit)),
    preVerificationGas: BigInt(op.preVerificationGas), gasFees: pack(BigInt(op.maxPriorityFeePerGas), BigInt(op.maxFeePerGas)),
    paymasterAndData: "0x" as Hex, signature: "0x" as Hex,
  };
  const userOpHash = await pub.readContract({ address: ENTRYPOINT, abi: EP_ABI, functionName: "getUserOpHash", args: [packed] });
  op.signature = toHex(ks.sign(q, Buffer.from(userOpHash.slice(2), "hex"), 256));
  const sent = await rpc<Hex>("eth_sendUserOperation", [op, ENTRYPOINT]);
  if (sent.toLowerCase() !== userOpHash.toLowerCase()) throw new Error("bundler returned an unexpected userOpHash");
  let rcpt: any = null;
  for (const deadline = Date.now() + 180_000; !rcpt && Date.now() < deadline;) {
    await new Promise((r) => setTimeout(r, 3000));
    rcpt = await rpc<any>("eth_getUserOperationReceipt", [userOpHash]).catch(() => null);
  }
  if (!rcpt) throw new Error("no receipt yet for " + userOpHash);
  const rec = {
    label: "transfer 0.001 QMS to the deployer", via: "bundler", leaf: q, epoch: Number(epoch), nonce: toHex(nonce), userOpHash,
    tx: rcpt.receipt.transactionHash, block: Number(rcpt.receipt.blockNumber), receiptGasUsed: Number(rcpt.receipt.gasUsed),
    userOpActualGasUsed: Number(rcpt.actualGasUsed), actualGasCostWei: BigInt(rcpt.actualGasCost).toString(), success: !!rcpt.success,
    verificationGasLimit: Number(VERIFICATION_GAS_LIMIT), at: new Date().toISOString(),
  };
  save({ userOps: [...(v2().userOps ?? []), rec] });
  console.log("userOp", JSON.stringify(rec));
}

// 5. on-chain state snapshot
const [keyEpoch, leavesUsed, spentToday, dailyLimit, securityDelay, gasCap, balance] = await Promise.all([
  read(account, "keyEpoch"), read(account, "leavesUsed"), read(account, "spentToday"), read(account, "dailyLimit"),
  read(account, "securityDelay"), read(account, "gasCostCapGwei"), pub.getBalance({ address: account }),
]);
save({ state: { keyEpoch: Number(keyEpoch), leavesUsed: Number(leavesUsed), spentTodayWei: String(spentToday), dailyLimitWei: String(dailyLimit),
  securityDelaySeconds: Number(securityDelay), gasCostCapGwei: Number(gasCap), balanceWei: balance.toString(), at: new Date().toISOString() } });
console.log("state", JSON.stringify(v2().state));
