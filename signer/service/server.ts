// Local signer service: keeps the LMS keystore on disk, signs server-side, submits via the local bundler,
// and serves the built demo UI. Binds to 127.0.0.1 only.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { PQWallet, ROOT_DIR } from "../src/aa.ts";

const PORT = Number(process.env.PORT ?? 8790);
const HOST = "127.0.0.1";
const STATIC = join(ROOT_DIR, "web", "dist");
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`, "http://127.0.0.1:5173", "http://localhost:5173"]);
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

const wallet = new PQWallet();
const VERIFICATION_CAP = 500_000;

function benchmark() {
  const read = (f: string) => JSON.parse(readFileSync(join(ROOT_DIR, "gas-report", f), "utf8"));
  const local = read("local.json"), node = read("node.json");
  const qms = node.target_qms_grind_256;
  const live = wallet.history().filter((o) => o.success && !o.deployedAccount && o.receiptGasUsed);
  const gas = live.map((o) => o.receiptGasUsed as number);
  return {
    cap: VERIFICATION_CAP,
    verificationGasLimit: 300_000,
    rows: [
      { label: "Reference verifier (before optimization)", gas: local.grind_256.verifier_ref.mean, kind: "ref" },
      { label: "Optimized verifier", gas: local.grind_256.verifier_asm.mean, kind: "opt" },
      { label: "Optimized verifier on QMS Testnet 2", gas: qms.verifier_asm.mean, kind: "opt" },
      { label: "validateUserOp on QMS Testnet 2", gas: qms.validateUserOp_frame_est.mean, kind: "opt" },
      { label: "Verifier worst case (any signature)", gas: local.grind_1.fit_verifier_asm.worst_case_990_steps, kind: "worst" },
    ],
    samples: { local: local.grind_256.verifier_asm.n ?? 64, qms: qms.verifier_asm.n },
    live: gas.length ? { ops: gas.length, mean: Math.round(gas.reduce((a, b) => a + b, 0) / gas.length), min: Math.min(...gas), max: Math.max(...gas) } : null,
  };
}

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function publicError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/^(invalid recipient address|invalid amount|amount must be)/.test(m)) return m;
  if (/exhausted/.test(m)) return "This key has used all of its one-time signatures. Rotate the key before sending.";
  const aa = m.match(/AA\d\d[^"\n,]*/);
  if (aa) return `The bundler rejected the operation (${aa[0].trim()}).`;
  if (/fetch failed|ECONNREFUSED/.test(m)) return "The bundler is offline. Start it and try again.";
  if (/no receipt yet/.test(m)) return "Submitted, but not included yet. Check the activity list in a minute.";
  return "The operation could not be sent. Check the service log for details.";
}

async function body(req: IncomingMessage): Promise<any> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const c of req) { size += c.length; if (size > 4096) throw new Error("body too large"); chunks.push(c); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function serveStatic(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://x");
  let p = normalize(join(STATIC, decodeURIComponent(url.pathname)));
  if (!p.startsWith(STATIC)) return json(res, 403, { error: "forbidden" });
  if (!existsSync(p) || statSync(p).isDirectory()) p = join(STATIC, "index.html");
  if (!existsSync(p)) return json(res, 404, { error: "UI not built" });
  res.writeHead(200, { "content-type": TYPES[extname(p)] ?? "application/octet-stream" });
  res.end(readFileSync(p));
}

createServer(async (req, res) => {
  try {
    if (req.url === "/api/status" && req.method === "GET") return json(res, 200, await wallet.status());
    if (req.url === "/api/benchmark" && req.method === "GET") return json(res, 200, benchmark());
    if (req.url === "/api/send" && req.method === "POST") {
      const origin = req.headers.origin;
      if (!origin || !ALLOWED_ORIGINS.has(origin)) return json(res, 403, { error: "Requests are only accepted from the local app." });
      const b = await body(req);
      const r = b.kind === "transfer" ? { kind: "transfer" as const, to: String(b.to ?? ""), amount: String(b.amount ?? "") } : { kind: "noop" as const };
      try { return json(res, 200, await wallet.send(r)); }
      catch (e) { console.error("send failed:", e); return json(res, 400, { error: publicError(e) }); }
    }
    if (req.url?.startsWith("/api/")) return json(res, 404, { error: "not found" });
    return serveStatic(req, res);
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: "Internal error." });
  }
}).listen(PORT, HOST, () => console.log(`PQ account demo on http://${HOST}:${PORT}`));
