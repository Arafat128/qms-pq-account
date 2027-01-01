import http from "node:http";
import { gasMinimumError } from "./gas-limits.mjs";

export const ALLOWED_METHODS = new Set([
  "eth_chainId",
  "eth_supportedEntryPoints",
  "eth_estimateUserOperationGas",
  "eth_sendUserOperation",
  "eth_getUserOperationByHash",
  "eth_getUserOperationReceipt",
  "pimlico_getUserOperationGasPrice",
]);

export const MAX_BODY_BYTES = 65_536;
export const MAX_UPSTREAM_BODY_BYTES = 2 * 1024 * 1024;
export const EXPECTED_CHAIN_ID = "0x4c18";

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

function safeJsonRpcId(id) {
  return typeof id === "string" || typeof id === "number" || id === null ? id : null;
}

function sendJson(res, status, payload, extraHeaders = {}, headOnly = false) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : body);
}

function singleIp(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return null;
  const ip = raw.trim();
  return /^[0-9a-fA-F:.]{2,45}$/.test(ip) && (ip.includes(".") || ip.includes(":")) ? ip.toLowerCase() : null;
}

/**
 * Extracts client IP. Render sits behind Cloudflare: the app receives `CF-Connecting-IP` (and
 * `True-Client-IP`) set by the edge to the real client, while X-Forwarded-For ends with the
 * Cloudflare edge IP and a private Render proxy IP (e.g. "<client>, 172.70.x.x, 10.x.x.x").
 * The rightmost X-Forwarded-For entry is therefore an infrastructure hop shared by many clients,
 * so prefer the edge-set client IP headers and fall back to X-Forwarded-For / the socket address.
 */
export function extractClientIp(req, trustProxy = true) {
  if (trustProxy) {
    const cf = singleIp(req.headers["cf-connecting-ip"]) || singleIp(req.headers["true-client-ip"]);
    if (cf) return cf;
    const xff = req.headers["x-forwarded-for"];
    const raw = Array.isArray(xff) ? xff.join(",") : xff;
    if (typeof raw === "string" && raw.trim().length > 0) {
      const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1];
    }
  }
  return req.socket?.remoteAddress || "unknown";
}

/**
 * Fixed-window per-IP rate limiter with bounded memory (prunes expired entries and evicts oldest
 * entries when maxEntries is reached so an IP flood cannot OOM a small instance).
 */
export class RateLimiter {
  constructor({ limit, windowMs = 60_000, maxEntries = 10_000, now = () => Date.now() }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.buckets = new Map();
  }

  check(ip) {
    const t = this.now();
    const existing = this.buckets.get(ip);
    if (existing && t < existing.resetAt) {
      if (existing.count >= this.limit) {
        const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - t) / 1000));
        return { allowed: false, retryAfterSec };
      }
      existing.count += 1;
      return { allowed: true, retryAfterSec: 0 };
    }

    if (existing) this.buckets.delete(ip);
    if (this.buckets.size >= this.maxEntries) this.prune(t);
    while (this.buckets.size >= this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }

    this.buckets.set(ip, { count: 1, resetAt: t + this.windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }

  prune(t = this.now()) {
    for (const [k, v] of this.buckets) {
      if (t >= v.resetAt) this.buckets.delete(k);
    }
  }

  get size() {
    return this.buckets.size;
  }
}

function readBodyLimited(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const lenHeader = req.headers["content-length"];
    if (lenHeader !== undefined) {
      const declared = Number(lenHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        const err = new Error("Payload Too Large");
        err.code = "PAYLOAD_TOO_LARGE";
        reject(err);
        return;
      }
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        const err = new Error("Payload Too Large");
        err.code = "PAYLOAD_TOO_LARGE";
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function postUpstream({ host, port, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: host,
        port,
        path: "/",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Connection: "close",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        res.on("data", (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > MAX_UPSTREAM_BODY_BYTES) {
            settled = true;
            res.destroy();
            reject(new Error("Upstream response too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode || 502,
            contentType: res.headers["content-type"] || "application/json; charset=utf-8",
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error("Upstream request timed out"));
    });
    req.on("error", reject);
    req.end(body);
  });
}

export function createProxyHandler(options = {}) {
  const upstreamHost = options.upstreamHost || "127.0.0.1";
  const upstreamPort = Number(options.upstreamPort || process.env.ALTO_INTERNAL_PORT || 4338);
  const expectedChainId = (options.expectedChainId || EXPECTED_CHAIN_ID).toLowerCase();
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 30_000;
  const healthTimeoutMs = options.healthTimeoutMs ?? 3_000;
  const trustProxy = options.trustProxy ?? true;
  const now = options.now || (() => Date.now());
  const healthLimiter = new RateLimiter({
    limit: options.healthRateLimit ?? 30,
    windowMs: options.rateWindowMs ?? 60_000,
    maxEntries: options.maxRateEntries ?? 10_000,
    now,
  });
  let healthInflight = null;
  function probeHealth() {
    if (!healthInflight) {
      healthInflight = (async () => {
        try {
          const probeBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] });
          const up = await postUpstream({ host: upstreamHost, port: upstreamPort, body: probeBody, timeoutMs: healthTimeoutMs });
          if (up.status === 200) {
            const parsed = JSON.parse(up.body.toString("utf8"));
            if (typeof parsed?.result === "string" && parsed.result.toLowerCase() === expectedChainId) return true;
          }
        } catch { /* unreachable */ }
        return false;
      })().finally(() => { healthInflight = null; });
    }
    return healthInflight;
  }

  const sendLimiter = new RateLimiter({
    limit: options.sendRateLimit ?? 10,
    windowMs: options.rateWindowMs ?? 60_000,
    maxEntries: options.maxRateEntries ?? 10_000,
    now,
  });
  const readLimiter = new RateLimiter({
    limit: options.readRateLimit ?? 60,
    windowMs: options.rateWindowMs ?? 60_000,
    maxEntries: options.maxRateEntries ?? 10_000,
    now,
  });

  return async function handleRequest(req, res) {
    const pathname = (req.url || "/").split("?")[0];

    if (pathname === "/health") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      const headOnly = req.method === "HEAD";
      const hRate = healthLimiter.check(extractClientIp(req, trustProxy));
      if (!hRate.allowed) {
        sendJson(res, 429, { error: "Too many health requests" }, { "Retry-After": String(hRate.retryAfterSec) }, headOnly);
        return;
      }
      if (await probeHealth()) {
        sendJson(res, 200, { ok: true, chainId: expectedChainId }, {}, headOnly);
        return;
      }
      sendJson(res, 503, { ok: false, status: "starting" }, { "Retry-After": "5" }, headOnly);
      return;
    }

    if (pathname !== "/") {
      sendJson(res, 404, { error: "Not Found" });
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
      return;
    }

    const ctHeader = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "";
    const mediaType = ctHeader.split(";")[0].trim().toLowerCase();
    if (mediaType !== "application/json") {
      sendJson(res, 415, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Unsupported Media Type: application/json required" },
      });
      return;
    }

    let rawBody;
    try {
      rawBody = await readBodyLimited(req, maxBodyBytes);
    } catch (err) {
      if (err && err.code === "PAYLOAD_TOO_LARGE") {
        sendJson(res, 413, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Request body exceeds 64 KB limit" },
        });
        return;
      }
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Failed to read request body" },
      });
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    if (Array.isArray(parsed)) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Batch requests are not allowed" },
      });
      return;
    }

    if (!parsed || typeof parsed !== "object" || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: safeJsonRpcId(parsed?.id),
        error: { code: -32600, message: "Invalid Request" },
      });
      return;
    }

    const id = safeJsonRpcId(parsed.id);

    if (!ALLOWED_METHODS.has(parsed.method)) {
      sendJson(res, 403, {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" },
      });
      return;
    }

    const clientIp = extractClientIp(req, trustProxy);
    const limiter = (parsed.method === "eth_sendUserOperation" || parsed.method === "eth_estimateUserOperationGas") ? sendLimiter : readLimiter;
    const rate = limiter.check(clientIp);
    if (!rate.allowed) {
      sendJson(
        res,
        429,
        {
          jsonrpc: "2.0",
          id,
          error: { code: -32005, message: "Too many requests. Please try again shortly." },
        },
        { "Retry-After": String(rate.retryAfterSec) }
      );
      return;
    }

    if (parsed.method === "eth_sendUserOperation" || parsed.method === "eth_estimateUserOperationGas") {
      const gasError = !Array.isArray(parsed.params)
        ? "params must be an array"
        : gasMinimumError(parsed.params[0]);
      if (gasError) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: gasError },
        });
        return;
      }
    }

    const cleanBody = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: parsed.method,
      params: parsed.params ?? [],
    });

    try {
      const up = await postUpstream({
        host: upstreamHost,
        port: upstreamPort,
        body: cleanBody,
        timeoutMs: upstreamTimeoutMs,
      });
      res.writeHead(up.status, {
        "Content-Type": up.contentType,
        "Content-Length": up.body.length,
        ...SECURITY_HEADERS,
      });
      res.end(up.body);
    } catch {
      sendJson(
        res,
        503,
        {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "Bundler is starting up or temporarily unavailable" },
        },
        { "Retry-After": "5" }
      );
    }
  };
}

export function createProxyServer(options = {}) {
  const server = http.createServer(createProxyHandler(options));
  server.requestTimeout = options.serverRequestTimeoutMs ?? 35_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
