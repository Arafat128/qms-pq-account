// Request handler for the local signer service (see server.ts). Exported as a factory so tests can drive it
// over HTTP with a stub wallet, without touching any keystore.
// Keeps the LMS keystore on disk, signs server-side, submits via the local bundler,
// and serves the built demo UI. Binds to 127.0.0.1 only. TESTNET ONLY: refuses to run on any chain other than
// QMS Testnet 2. POST /api/send requires the per-session token, an explicit confirmation bound to chain,
// recipient and amount, and is protected by a rate limit and a cumulative session spend cap.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { formatEther } from "viem";
import { ROOT_DIR, isMaybeSubmitted } from "../src/aa.ts";
import {
  SessionSpend, SlidingWindowLimiter, checkConfirmation, resolveStaticFile, tokenMatches, SESSION_SPEND_CAP, type SendRequest,
} from "./guard.ts";

export const TESTNET_CHAIN_ID = 19480;
export const HOST = "127.0.0.1";

export interface DemoWallet {
  cfg: { chainId: number };
  status(): Promise<unknown>;
  history(): { success: boolean; deployedAccount?: boolean; receiptGasUsed?: number }[];
  send(req: SendRequest): Promise<unknown>;
}

export interface AppOptions {
  wallet: DemoWallet;
  staticDir?: string;
  port?: number;
  token?: string;
  limiter?: SlidingWindowLimiter;
  spend?: SessionSpend;
}

export function createSignerApp(opts: AppOptions) {
  const { wallet } = opts;
  const PORT = opts.port ?? 8790;
  const STATIC = opts.staticDir ?? join(ROOT_DIR, "web", "dist");
  const ALLOWED_ORIGINS = new Set(["http://127.0.0.1:" + PORT, "http://localhost:" + PORT, "http://127.0.0.1:5173", "http://localhost:5173"]);
  const ALLOWED_HOSTS = new Set(["127.0.0.1:" + PORT, "localhost:" + PORT, "127.0.0.1:5173", "localhost:5173"]);
  const SESSION_TOKEN = opts.token ?? randomBytes(32).toString("hex");
  const limiter = opts.limiter ?? new SlidingWindowLimiter();
  const spend = opts.spend ?? new SessionSpend();
  if (wallet.cfg.chainId !== TESTNET_CHAIN_ID) throw new Error("This demo signer is testnet-only and refuses to run on chain " + wallet.cfg.chainId + ".");

  const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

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

  function json(res: ServerResponse, code: number, body: unknown, headers: Record<string, string> = {}) {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
    res.end(JSON.stringify(body));
  }

  function publicError(e: unknown): string {
    const m = e instanceof Error ? e.message : String(e);
    if (/^(invalid recipient address|invalid amount|amount must be)/.test(m)) return m;
    if (/exhausted/.test(m)) return "This key has used all of its one-time signatures. Rotate the key before sending.";
    const aa = m.match(/AA\d\d[^"\n,]*/);
    if (aa) return "The bundler rejected the operation (" + aa[0].trim() + ").";
    if (/fetch failed|ECONNREFUSED/.test(m)) return "The bundler is offline. Start it and try again.";
    if (/no receipt yet/.test(m)) return "Submitted, but not included yet. Check the activity list in a minute.";
    return "The operation could not be sent. Check the service log for details.";
  }

  async function body(req: IncomingMessage): Promise<any> {
    let size = 0; const chunks: Buffer[] = [];
    for await (const c of req) { size += c.length; if (size > 4096) throw new Error("body too large"); chunks.push(c); }
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  }

  function hostAllowed(req: IncomingMessage): boolean {
    return /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(String(req.headers.host ?? "").toLowerCase());
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse) {
    const r = resolveStaticFile(STATIC, req.url ?? "/");
    if (r.status !== 200) {
      const msg = r.status === 400 ? "bad request" : r.status === 403 ? "forbidden" : "not found";
      return json(res, r.status, { error: r.status === 404 && !existsIndex() ? "UI not built" : msg });
    }
    const type = TYPES[extname(r.file)] ?? "application/octet-stream";
    let data: Buffer = readFileSync(r.file);
    if (extname(r.file) === ".html") {
      const meta = '<meta name="signer-token" content="' + SESSION_TOKEN + '" />';
      const html = data.toString("utf8");
      data = Buffer.from(html.includes("</head>") ? html.replace("</head>", "    " + meta + "\n  </head>") : meta + html, "utf8");
    }
    res.writeHead(200, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(data);
  }

  function existsIndex(): boolean {
    return resolveStaticFile(STATIC, "/").status === 200;
  }

  return createServer(async (req, res) => {
    try {
      if (!hostAllowed(req)) return json(res, 403, { error: "Requests are only accepted from the local app." });
      if (req.url === "/api/status" && req.method === "GET") return json(res, 200, await wallet.status());
      if (req.url === "/api/benchmark" && req.method === "GET") return json(res, 200, benchmark());
      // Session token for the dev server UI (Vite serves its own index.html, so it cannot receive the injected meta tag).
      // Same-origin policy keeps the response unreadable to other sites; no CORS headers are ever sent.
      if (req.url === "/api/session" && req.method === "GET") {
        const origin = req.headers.origin;
        if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) return json(res, 403, { error: "Requests are only accepted from the local app." });
        if (req.headers["sec-fetch-site"] === "cross-site") return json(res, 403, { error: "Requests are only accepted from the local app." });
        return json(res, 200, { token: SESSION_TOKEN, chainId: TESTNET_CHAIN_ID, sessionSpendCapQms: formatEther(SESSION_SPEND_CAP) });
      }
      if (req.url === "/api/send" && req.method === "POST") {
        const origin = req.headers.origin;
        if (!origin || !ALLOWED_ORIGINS.has(origin)) return json(res, 403, { error: "Requests are only accepted from the local app." });
        if (!tokenMatches(req.headers["x-signer-token"], SESSION_TOKEN)) return json(res, 401, { error: "Missing or invalid session token. Reload the app." });
        if (!limiter.allow()) {
          return json(res, 429, { error: "Too many send requests. Wait a minute and try again." }, { "retry-after": String(limiter.retryAfterSeconds()) });
        }
        const b = await body(req);
        const c = checkConfirmation(b, TESTNET_CHAIN_ID);
        if (!c.ok) return json(res, c.status, { error: c.error });
        if (!spend.reserve(c.valueWei)) {
          return json(res, 403, { error: "This demo session has reached its cumulative spend cap of " + formatEther(SESSION_SPEND_CAP) + " QMS. Restart the service to reset it." });
        }
        try { return json(res, 200, await wallet.send(c.req)); }
        catch (e) {
          // If the op may already have been accepted by the bundler (PQWallet marks such errors, whatever their
          // message: receipt timeout, unexpected hash, unreadable receipt, failed record write), or the message says
          // so, keep the reservation counted against the session cap instead of releasing it.
          const msg = e instanceof Error ? e.message : String(e);
          if (!isMaybeSubmitted(e) && !/no receipt yet|may still be pending|unexpected userOpHash/.test(msg)) spend.release(c.valueWei);
          console.error("send failed:", e);
          return json(res, 400, { error: publicError(e) });
        }
      }
      if (req.url?.startsWith("/api/")) return json(res, 404, { error: "not found" });
      if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method not allowed" });
      return serveStatic(req, res);
    } catch (e) {
      console.error(e);
      return json(res, 500, { error: "Internal error." });
    }
  });
}
