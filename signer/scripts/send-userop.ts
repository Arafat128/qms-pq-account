// Sends one LMS-signed UserOperation through the local bundler.
// Usage: node scripts/send-userop.ts noop | transfer <to> <amountQMS>
import { PQWallet } from "../src/aa.ts";

const [kind, to, amount] = process.argv.slice(2);
const w = new PQWallet();
const rec = kind === "transfer" ? await w.send({ kind: "transfer", to, amount }) : await w.send({ kind: "noop" });
console.log(JSON.stringify(rec, null, 1));
