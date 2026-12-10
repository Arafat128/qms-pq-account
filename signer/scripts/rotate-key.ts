// Rotate the account's LMS key (e.g. before the 1,024 one-time signatures run out).
//   node scripts/rotate-key.ts            plan only: create the next key and simulate rotateKey, sends nothing
//   node scripts/rotate-key.ts --execute  sign rotateKey with the current key, send it via the bundler, switch keys
import { existsSync, writeFileSync, readFileSync } from "node:fs";
import { join, basename } from "node:path";
import { encodeFunctionData, toHex, type Hex } from "viem";
import { ACCOUNT_ABI, KEYS_DIR, PQWallet, loadConfig } from "../src/aa.ts";
import { LmsKeystore } from "../src/keystore.ts";

const execute = process.argv.includes("--execute");
const cfg = loadConfig();
const w = new PQWallet(cfg);
const epoch = Number(await w.client.readContract({ address: w.account, abi: ACCOUNT_ABI, functionName: "keyEpoch" }));
const nextName = `qms-testnet-e${epoch + 1}`;
const nextDir = join(KEYS_DIR, nextName);
const next = existsSync(join(nextDir, "key.json")) ? LmsKeystore.open(nextDir) : LmsKeystore.generate(nextDir);
if (next.status().next !== 0) throw new Error(`${nextName} has already been used; refusing to install it`);
const I = toHex(next.publicKey.I), root = toHex(next.publicKey.root);
const data = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "rotateKey", args: [I as Hex, root as Hex] });

// rotateKey only accepts calls from the account itself; simulating with from = account proves the call is valid.
await w.client.call({ account: w.account, to: w.account, data });
const current = w.ks.status();
console.log(JSON.stringify({
  account: w.account, currentEpoch: epoch, currentKey: basename(cfg.keyDir), leavesUsed: `${current.next}/${current.capacity}`,
  nextKey: nextName, nextPublicKey: toHex(next.publicKeyBytes), simulation: "rotateKey succeeds when called by the account",
}, null, 1));

if (!execute) { console.log("Plan only. Re-run with --execute to rotate (uses one leaf of the current key)."); process.exit(0); }

const rec = await w.call(w.account, 0n, data, `rotate key to epoch ${epoch + 1}`);
if (!rec.success) throw new Error("rotation userOp failed");
const onchain = await w.client.readContract({ address: w.account, abi: ACCOUNT_ABI, functionName: "lmsRoot" });
if ((onchain as string).toLowerCase() !== root.toLowerCase()) throw new Error("on-chain root does not match the new key");
writeFileSync(join(KEYS_DIR, "ACTIVE"), nextName + "\n");
const d = JSON.parse(readFileSync(cfg.deployment, "utf8"));
d.keyRotations = [...(d.keyRotations ?? []), { epoch: epoch + 1, publicKey: toHex(next.publicKeyBytes), tx: rec.tx, userOpHash: rec.userOpHash }];
d.lmsPublicKey = { I, root, publicKey: toHex(next.publicKeyBytes) };
writeFileSync(cfg.deployment, JSON.stringify(d, null, 2) + "\n");
console.log(`Rotated to epoch ${epoch + 1}: ${rec.tx}. The new key is now active.`);
