// Local signer service entry point: opens the LMS keystore, binds to 127.0.0.1 only, and serves the demo UI.
// TESTNET ONLY: refuses to run on any chain other than QMS Testnet 2.
import { PQWallet } from "../src/aa.ts";
import { createSignerApp, HOST } from "./app.ts";

const PORT = Number(process.env.PORT ?? 8790);
const wallet = new PQWallet();
const server = createSignerApp({ wallet, port: PORT });
server.listen(PORT, HOST, () => console.log("PQ account demo (testnet only) on http://" + HOST + ":" + PORT));
