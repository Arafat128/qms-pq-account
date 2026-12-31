import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { applySecurityHeaders, corsGate, parseAllowlist } from "./http.mjs";
import { getStats } from "./stats.mjs";

const root = resolve(fileURLToPath(new URL("../dist", import.meta.url)));
const port = Number(process.env.PORT || 4173);
const allowlist = parseAllowlist(process.env.WEB_ORIGIN_ALLOWLIST);

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

function safeFile(urlPath) {
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  const rel = normalize(decoded).replace(/^(\.\.(\/|\\|$))+/, "");
  const full = resolve(join(root, rel));
  if (full !== root && !full.startsWith(root + sep)) return null;
  return full;
}

function sendFile(res, file) {
  const type = TYPES[extname(file)] || "application/octet-stream";
  applySecurityHeaders(res);
  res.writeHead(200, { "Content-Type": type, "Cache-Control": file.endsWith("index.html") ? "no-store" : "public, max-age=3600" });
  createReadStream(file).pipe(res);
}

export function createSiteServer() {
  return createServer(async (req, res) => {
    const url = req.url || "/";
    if (!corsGate(req, res, allowlist)) return;
    if (req.method === "OPTIONS") {
      applySecurityHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.startsWith("/api/stats")) {
      applySecurityHeaders(res);
      if (req.method !== "GET") {
        res.writeHead(405, { Allow: "GET", "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      try {
        const data = await getStats();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(data));
      } catch {
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: false, live: false }));
      }
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      applySecurityHeaders(res);
      res.writeHead(405);
      res.end();
      return;
    }

    const pathname = url.split("?")[0];
    let file;
    try {
      file = safeFile(pathname === "/" ? "/index.html" : pathname);
    } catch (e) {
      if (!(e instanceof URIError)) throw e;
      applySecurityHeaders(res);
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad request");
      return;
    }
    if (file && existsSync(file) && statSync(file).isFile()) {
      sendFile(res, file);
      return;
    }
    const spa = join(root, "index.html");
    if (existsSync(spa)) {
      sendFile(res, spa);
      return;
    }
    applySecurityHeaders(res);
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  createSiteServer().listen(port, "0.0.0.0", () => {
    console.log(`PQ Wallet site http://127.0.0.1:${port}`);
    getStats().catch(() => {});
  });
}
