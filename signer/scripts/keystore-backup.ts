// Encrypted backup and restore for the LMS keystore (scrypt + AES-256-GCM). The passphrase is read from a hidden
// prompt (or LMS_BACKUP_PASSPHRASE for unattended use) and is never stored.
//   node scripts/keystore-backup.ts backup  [--out <file>]
//   node scripts/keystore-backup.ts restore --in <file> --dir <empty key dir> [--skip 16] [--offline]
// Restore checks the chain: every leaf already consumed on chain is skipped, plus a safety margin for operations
// that were signed but never included, so a restored key never signs a leaf twice.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { createPublicClient, defineChain, http, type Address } from "viem";
import { ACCOUNT_ABI, ENTRYPOINT, ROOT_DIR, loadConfig } from "../src/aa.ts";
import { createBackup, decryptBackup, restoreBackup } from "../src/backup.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { out: { type: "string" }, in: { type: "string" }, dir: { type: "string" }, skip: { type: "string", default: "16" }, offline: { type: "boolean", default: false } },
});

function ask(question: string): Promise<string> {
  if (process.env.LMS_BACKUP_PASSPHRASE) return Promise.resolve(process.env.LMS_BACKUP_PASSPHRASE);
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
  let muted = false;
  out._writeToOutput = (s) => { if (!muted || s.includes("\n")) out.output.write(muted ? "\n" : s); };
  return new Promise((res) => { rl.question(question, (a) => { rl.close(); res(a); }); muted = true; });
}

const cfg = loadConfig();
const EP_NONCE = [{ type: "function", name: "getNonce", stateMutability: "view", inputs: [{ name: "sender", type: "address" }, { name: "key", type: "uint192" }], outputs: [{ type: "uint256" }] }] as const;

if (positionals[0] === "backup") {
  const pass = await ask("Backup passphrase: ");
  if (!process.env.LMS_BACKUP_PASSPHRASE && (await ask("Repeat passphrase: ")) !== pass) throw new Error("passphrases do not match");
  const blob = createBackup(cfg.keyDir, pass);
  const out = values.out ?? join(ROOT_DIR, "signer", "backups", `${basename(cfg.keyDir)}-${new Date().toISOString().replace(/[:.]/g, "-")}.lmsbak`);
  mkdirSync(join(out, ".."), { recursive: true });
  writeFileSync(out, blob, { mode: 0o600, flag: "wx" });
  console.log(JSON.stringify({ key: basename(cfg.keyDir), file: basename(out), bytes: blob.length }, null, 1));
} else if (positionals[0] === "restore") {
  if (!values.in || !values.dir) throw new Error("restore needs --in <file> and --dir <empty key dir>");
  const blob = readFileSync(values.in);
  const pass = await ask("Backup passphrase: ");
  const payload = decryptBackup(blob, pass);
  const key = JSON.parse(payload.files["key.json"]);
  let minNext = 0;
  if (!values.offline) {
    const deployment = JSON.parse(readFileSync(cfg.deployment, "utf8"));
    const account = deployment.contracts.PQAccount.address as Address;
    const chain = defineChain({ id: cfg.chainId, name: "qms", nativeCurrency: { name: "QMS", symbol: "QMS", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } });
    const client = createPublicClient({ chain, transport: http(cfg.rpcUrl) });
    const onChainRoot = (await client.readContract({ address: account as Address, abi: ACCOUNT_ABI, functionName: "lmsRoot" })) as string;
    if (onChainRoot.toLowerCase() !== `0x${key.root}`) throw new Error("this backup is not the account's active key; use --offline to restore it anyway");
    const epoch = BigInt(await client.readContract({ address: account as Address, abi: ACCOUNT_ABI, functionName: "keyEpoch" }) as bigint);
    const used = async (q: number) => (await client.readContract({ address: ENTRYPOINT, abi: EP_NONCE, functionName: "getNonce", args: [account as Address, (epoch << 32n) | BigInt(q)] })) % (1n << 64n) > 0n;
    let last = -1;
    for (let q = 0, gap = 0; q < 1024 && gap < 32; q++) { if (await used(q)) { last = q; gap = 0; } else gap++; }
    minNext = Math.min(1024, last + 1 + Number(values.skip));
  }
  const r = restoreBackup(blob, pass, values.dir, minNext);
  console.log(JSON.stringify({ restoredTo: basename(values.dir), backupCreated: r.createdAt, backupCounter: r.backupNext, nextLeaf: r.next }, null, 1));
} else {
  console.error("usage: keystore-backup.ts backup [--out file] | restore --in file --dir dir [--skip n] [--offline]");
  process.exit(2);
}
