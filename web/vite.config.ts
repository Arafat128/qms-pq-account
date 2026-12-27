import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { corsGate, parseAllowlist, applySecurityHeaders } from "./server/http.mjs";
import { getStats } from "./server/stats.mjs";

function statsApi(): Plugin {
  const allowlist = parseAllowlist(process.env.WEB_ORIGIN_ALLOWLIST);
  const attach = (server: { middlewares: { use: (fn: (req: any, res: any, next: () => void) => void) => void } }) => {
    server.middlewares.use(async (req, res, next) => {
      if (!req.url?.startsWith("/api/stats")) return next();
      if (!corsGate(req, res, allowlist)) return;
      applySecurityHeaders(res);
      try {
        const data = await getStats();
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end(JSON.stringify(data));
      } catch {
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, live: false }));
      }
    });
  };
  return {
    name: "qms-stats-api",
    configureServer: attach,
    configurePreviewServer: attach,
  };
}

export default defineConfig({
  plugins: [react(), statsApi()],
  server: { host: "127.0.0.1", port: 5173, proxy: { "/api/session": "http://127.0.0.1:8790", "/api/status": "http://127.0.0.1:8790", "/api/send": "http://127.0.0.1:8790", "/api/benchmark": "http://127.0.0.1:8790" } },
  preview: { host: "127.0.0.1", port: 4173 },
  appType: "spa",
});
