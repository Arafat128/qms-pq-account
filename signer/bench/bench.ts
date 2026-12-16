import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  createPublicClient, createWalletClient, encodeFunctionData, decodeFunctionResult, http, keccak256,
  encodeAbiParameters, toHex, type Abi, type Address, type Hex,
} from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { LmsKeystore } from "../src/keystore.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { values } = parseArgs({
  options: {
    rpc: { type: "string", default: "http://127.0.0.1:8545" },
    target: { type: "string" },
    label: { type: "string", default: "qms" },
    n: { type: "string", default: "32" },
    "target-n": { type: "string", default: "8" },
    grinds: { type: "string", default: "1,256" },
  },
});

// Funded by anvil at genesis. Derived from its public test mnemonic so no key literal sits in the repo;
// BENCH_PRIVATE_KEY overrides it for any other local chain.
const ANVIL_MNEMONIC = "test test test test test test test test test test test junk";
const benchAccount = process.env.BENCH_PRIVATE_KEY ? privateKeyToAccount(process.env.BENCH_PRIVATE_KEY as Hex) : mnemonicToAccount(ANVIL_MNEMONIC);
const art = (file: string, name: string) => JSON.parse(readFileSync(join(root, "out", file, `${name}.json`), "utf8"));
const Probe = art("GasProbe.sol", "GasProbe"), Account = art("PQAccount.sol", "PQAccount"), EP = art("EntryPoint.sol", "EntryPoint");
const ks = LmsKeystore.open(join(root, "test", "fixtures", "lms-testkey"));
const I = toHex(ks.publicKey.I), ROOT = toHex(ks.publicKey.root);
const N = Number(values.n), TN = Number(values["target-n"]), GRINDS = values.grinds!.split(",").map(Number);

const local = createPublicClient({ transport: http(values.rpc) });
const wallet = createWalletClient({ account: benchAccount, transport: http(values.rpc) });

async function deploy(a: { abi: Abi; bytecode: { object: Hex } }, args: unknown[] = []): Promise<Address> {
  const chain = { id: await local.getChainId(), name: "local", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [values.rpc!] } } };
  const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, chain });
  const r = await local.waitForTransactionReceipt({ hash });
  return r.contractAddress!;
}

type Op = { sender: Address; nonce: bigint; initCode: Hex; callData: Hex; accountGasLimits: Hex; preVerificationGas: bigint; gasFees: Hex; paymasterAndData: Hex; signature: Hex };
const pad = (x: bigint) => toHex(x, { size: 32 });
const mkOp = (sender: Address, nonce: bigint, callData: Hex): Op => ({
  sender, nonce, initCode: "0x", callData,
  accountGasLimits: pad((400_000n << 128n) | 100_000n), preVerificationGas: 100_000n,
  gasFees: pad((1_000_000_000n << 128n) | 2_000_000_000n), paymasterAndData: "0x", signature: "0x",
});
const sign = (q: number, h: Hex, grind: number): Hex => toHex(ks.signUnmanaged(q, Buffer.from(h.slice(2), "hex"), grind));

async function rpc(url: string, method: string, params: unknown[]): Promise<any> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

async function call(url: string, to: Address, data: Hex, overrides?: object): Promise<Hex> {
  return rpc(url, "eth_call", overrides ? [{ to, data, gas: toHex(15_000_000) }, "latest", overrides] : [{ to, data, gas: toHex(15_000_000) }, "latest"]);
}

function stats(xs: number[]) {
  const a = [...xs].sort((x, y) => x - y);
  return { n: a.length, mean: Math.round(a.reduce((s, x) => s + x, 0) / a.length), min: a[0], max: a[a.length - 1], p95: a[Math.ceil(0.95 * a.length) - 1] };
}

const probeAddr = await deploy(Probe);
const accProbe = await deploy(Account, [probeAddr, I, ROOT]);
const ep = await deploy(EP);
const acc = await deploy(Account, [ep, I, ROOT]);
const chain = { id: await local.getChainId(), name: "local", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [values.rpc!] } } };
await local.waitForTransactionReceipt({ hash: await wallet.sendTransaction({ to: acc, value: 10n ** 19n, chain }) });

const verifyData = (fn: string, h: Hex, sig: Hex) => encodeFunctionData({ abi: Probe.abi, functionName: fn, args: [I, ROOT, h, sig] });
const measureData = (op: Op, h: Hex) => encodeFunctionData({ abi: Probe.abi, functionName: "measure", args: [op, h] });
const dec = (fn: string, r: Hex) => decodeFunctionResult({ abi: Probe.abi, functionName: fn, data: r }) as readonly [unknown, bigint];

const report: Record<string, unknown> = { node: await rpc(values.rpc!, "web3_clientVersion", []), n: N };
for (const [gi, grind] of GRINDS.entries()) {
  const v: number[] = [], vr: number[] = [], vu: number[] = [], vuProbe: number[] = [], ho: number[] = [];
  for (let k = 0; k < N; k++) {
    const h = keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "uint256" }], ["node-bench", BigInt(grind), BigInt(k)]));
    const sig = sign(k, h, grind);
    const [ok, g] = dec("measureVerify", await call(values.rpc!, probeAddr, verifyData("measureVerify", h, sig)));
    const [okr, gr] = dec("measureVerifyRef", await call(values.rpc!, probeAddr, verifyData("measureVerifyRef", h, sig)));
    if (!ok || !okr) throw new Error("verify failed");
    v.push(Number(g)); vr.push(Number(gr));

    const pop = { ...mkOp(accProbe, BigInt(k) << 64n, "0x"), signature: sig };
    const md = measureData(pop, h);
    const [vd, gp] = dec("measure", await call(values.rpc!, probeAddr, md));
    if (vd !== 0n) throw new Error("validateUserOp failed");
    vuProbe.push(Number(gp));
    const tr = await rpc(values.rpc!, "debug_traceCall", [{ to: probeAddr, data: md, gas: toHex(15_000_000) }, "latest", { tracer: "callTracer" }]);
    vu.push(parseInt(tr.calls[0].gasUsed, 16));

    const callData = encodeFunctionData({ abi: Account.abi, functionName: "execute", args: ["0x000000000000000000000000000000000000dEaD", BigInt(k + 1), "0x"] });
    const leaf = gi * N + k;
    const op = mkOp(acc, BigInt(leaf) << 64n, callData);
    const uh = (await local.readContract({ address: ep, abi: EP.abi, functionName: "getUserOpHash", args: [op] })) as Hex;
    op.signature = sign(leaf, uh, grind);
    await local.simulateContract({ address: ep, abi: EP.abi, functionName: "handleOps", args: [[op], wallet.account.address], account: wallet.account });
    const hash = await wallet.writeContract({ address: ep, abi: EP.abi, functionName: "handleOps", args: [[op], wallet.account.address], chain, gas: 2_000_000n });
    const r = await local.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error("handleOps failed");
    ho.push(Number(r.gasUsed));
  }
  const overhead = Math.round(vuProbe.reduce((s, x, i) => s + x - vu[i], 0) / N);
  report[`grind_${grind}`] = {
    verifier_asm: stats(v), verifier_ref: stats(vr), validateUserOp_frame: stats(vu), handleOps_tx_gasUsed: stats(ho),
    probe_call_overhead: overhead,
  };
  console.log(`grind ${grind}:`, JSON.stringify(report[`grind_${grind}`]));

  if (values.target) {
    const code = async (a: Address) => rpc(values.rpc!, "eth_getCode", [a, "latest"]);
    const slot = async (a: Address, s: number) => rpc(values.rpc!, "eth_getStorageAt", [a, toHex(s), "latest"]);
    const overrides = {
      [probeAddr]: { code: await code(probeAddr) },
      [accProbe]: { code: await code(accProbe), state: { [pad(0n)]: await slot(accProbe, 0), [pad(1n)]: await slot(accProbe, 1) } },
    };
    const tv: number[] = [], tu: number[] = [];
    for (let k = 0; k < TN; k++) {
      const h = keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "uint256" }], ["target-bench", BigInt(grind), BigInt(k)]));
      const sig = sign(k, h, grind);
      const [ok, g] = dec("measureVerify", await call(values.target, probeAddr, verifyData("measureVerify", h, sig), overrides));
      const [lv, lg] = dec("measureVerify", await call(values.rpc!, probeAddr, verifyData("measureVerify", h, sig)));
      if (!ok || !lv) throw new Error("target verify failed");
      const pop = { ...mkOp(accProbe, BigInt(k) << 64n, "0x"), signature: sig };
      const [vd, gp] = dec("measure", await call(values.target, probeAddr, measureData(pop, h), overrides));
      if (vd !== 0n) throw new Error("target validateUserOp failed");
      tv.push(Number(g)); tu.push(Number(gp) - overhead);
      if (g !== lg) console.log(`  note: target verifier gas ${g} differs from local ${lg} for sample ${k}`);
    }
    report[`target_${values.label}_grind_${grind}`] = { verifier_asm: stats(tv), validateUserOp_frame_est: stats(tu), method: "eth_call with state override (no deployment)" };
    console.log(`  ${values.label}:`, JSON.stringify(report[`target_${values.label}_grind_${grind}`]));
  }
}
mkdirSync(join(root, "gas-report"), { recursive: true });
writeFileSync(join(root, "gas-report", "node.json"), JSON.stringify(report, null, 1));
