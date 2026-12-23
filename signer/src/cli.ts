import { parseArgs } from "node:util";
import { LmsKeystore, testSeed } from "./keystore.ts";


const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: "string" }, q: { type: "string" }, msg: { type: "string" }, grind: { type: "string" },
    test: { type: "boolean" }, force: { type: "boolean" }, label: { type: "string" },
  },
});

const cmd = positionals[0];
const dir = values.dir ?? "keys/default";
const msgBytes = () => {
  const m = values.msg ?? "";
  if (!/^0x([0-9a-fA-F]{2})*$/.test(m)) throw new Error("--msg must be 0x-prefixed hex");
  return Buffer.from(m.slice(2), "hex");
};
const grind = values.grind ? Number(values.grind) : undefined;
const out = (s: string) => process.stdout.write(s);

switch (cmd) {
  case "keygen": {
    const ks = values.test
      ? LmsKeystore.generate(dir, { seed: testSeed(values.label ?? "default"), I: testSeed(`${values.label ?? "default"}/I`).subarray(0, 16), testOnly: true, force: values.force })
      : LmsKeystore.generate(dir, { force: values.force });
    const pk = ks.publicKey;
    out(JSON.stringify({ dir, testOnly: ks.testOnly, I: `0x${pk.I.toString("hex")}`, root: `0x${pk.root.toString("hex")}`, publicKey: `0x${ks.publicKeyBytes.toString("hex")}` }, null, 1) + "\n");
    break;
  }
  case "pubkey": {
    const ks = LmsKeystore.open(dir);
    out(JSON.stringify({ I: `0x${ks.publicKey.I.toString("hex")}`, root: `0x${ks.publicKey.root.toString("hex")}`, publicKey: `0x${ks.publicKeyBytes.toString("hex")}`, ...ks.status() }, null, 1) + "\n");
    break;
  }
  case "status": out(JSON.stringify(LmsKeystore.open(dir).status()) + "\n"); break;
  case "restore-state": out(JSON.stringify(LmsKeystore.open(dir).restoreFromLog()) + "\n"); break;
  case "reserve": out(`${LmsKeystore.open(dir).reserve()}\n`); break;
  case "sign": out(`0x${LmsKeystore.open(dir).sign(Number(values.q), msgBytes(), grind).toString("hex")}`); break;
  case "sign-next": {
    const { q, sig } = LmsKeystore.open(dir).signNext(msgBytes(), grind);
    out(JSON.stringify({ q, signature: `0x${sig.toString("hex")}` }) + "\n");
    break;
  }
  case "test-sign": out(`0x${LmsKeystore.open(dir).signUnmanaged(Number(values.q), msgBytes(), grind ?? 1).toString("hex")}`); break;
  default:
    process.stderr.write("usage: cli.ts <keygen|pubkey|status|restore-state|reserve|sign|sign-next|test-sign> --dir <keydir> [--q n] [--msg 0x..] [--grind n] [--test --label s]\nSet LMS_KEYSTORE_PASSPHRASE (12+ chars) to encrypt a live LMS seed at rest; test-only keys stay plaintext.\n");
    process.exit(2);
}
