// Request guards for the local, testnet-only demo signer service: session-token check, sliding-window rate
// limit, cumulative session spend cap, explicit confirmation check, and canonical static-file containment.
import { timingSafeEqual } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { getAddress, isAddress, parseEther } from "viem";

export const SESSION_SPEND_CAP = parseEther("0.05");
export const RATE_LIMIT_MAX = 5;
export const RATE_LIMIT_WINDOW_MS = 60_000;

/** Constant-time comparison of the X-Signer-Token header against the per-session token. */
export function tokenMatches(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== "string" || header.length === 0) return false;
  const a = Buffer.from(header, "utf8"), b = Buffer.from(token, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class SlidingWindowLimiter {
  private hits: number[] = [];
  readonly max: number;
  readonly windowMs: number;
  constructor(max = RATE_LIMIT_MAX, windowMs = RATE_LIMIT_WINDOW_MS) { this.max = max; this.windowMs = windowMs; }
  /** Records a hit and returns true if it is within the limit. */
  allow(now = Date.now()): boolean {
    this.hits = this.hits.filter((t) => now - t < this.windowMs);
    if (this.hits.length >= this.max) return false;
    this.hits.push(now);
    return true;
  }
  retryAfterSeconds(now = Date.now()): number {
    const oldest = this.hits.find((t) => now - t < this.windowMs);
    return oldest === undefined ? 0 : Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
  }
}

export class SessionSpend {
  private spent = 0n;
  readonly cap: bigint;
  constructor(cap = SESSION_SPEND_CAP) { this.cap = cap; }
  get spentWei(): bigint { return this.spent; }
  /** Reserves amount against the cap; returns false (and reserves nothing) if it would exceed the cap. */
  reserve(amount: bigint): boolean {
    if (amount < 0n || this.spent + amount > this.cap) return false;
    this.spent += amount;
    return true;
  }
  release(amount: bigint): void { this.spent = this.spent > amount ? this.spent - amount : 0n; }
}

export type SendRequest = { kind: "noop" } | { kind: "transfer"; to: string; amount: string };
export type Confirmed =
  | { ok: true; req: SendRequest; valueWei: bigint }
  | { ok: false; status: number; error: string };

/**
 * Requires an explicit confirmation bound to the chain and, for transfers, the recipient and amount:
 * { confirm: true, chainId, kind: "transfer", to, amountQms } or { confirm: true, chainId, kind: "noop" }.
 */
export function checkConfirmation(b: unknown, chainId: number): Confirmed {
  const bad = (error: string): Confirmed => ({ ok: false, status: 400, error });
  if (!b || typeof b !== "object") return bad("Invalid request.");
  const r = b as Record<string, unknown>;
  if (r.confirm !== true) return bad("Confirm the operation in the app before sending.");
  if (typeof r.chainId !== "number" || r.chainId !== chainId) return bad("The confirmed chain does not match this service (QMS Testnet 2 only).");
  if (r.kind === "noop") return { ok: true, req: { kind: "noop" }, valueWei: 0n };
  if (r.kind !== "transfer") return bad("Unknown operation kind.");
  if (typeof r.to !== "string" || !isAddress(r.to)) return bad("invalid recipient address");
  if (typeof r.amountQms !== "string" || !/^\d+(\.\d{1,18})?$/.test(r.amountQms)) return bad("invalid amount");
  return { ok: true, req: { kind: "transfer", to: getAddress(r.to), amount: r.amountQms }, valueWei: parseEther(r.amountQms) };
}

export type StaticResult = { status: 200; file: string } | { status: 400 | 403 | 404 };

/**
 * Maps a request URL to a file strictly inside distDir. Resolves symlinks/junctions before checking containment,
 * requires a path-separator boundary (so a sibling like "dist-evil" never matches), and serves only regular files.
 * Missing paths fall back to index.html (single-page app), which is itself checked the same way.
 */
export function resolveStaticFile(distDir: string, rawUrl: string): StaticResult {
  const pathOnly = rawUrl.split(/[?#]/, 1)[0];
  let decoded: string;
  try { decoded = decodeURIComponent(pathOnly); } catch { return { status: 400 }; }
  if (decoded.includes("\0") || pathOnly.includes("\0")) return { status: 400 };
  if (decoded.includes("\\")) return { status: 403 };

  let root: string;
  try { root = realpathSync.native(distDir); } catch { return { status: 404 }; }

  const inside = (p: string) => {
    const rel = relative(root, p);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes(".."));
  };
  const check = (candidate: string): StaticResult | null => {
    if (!inside(candidate)) return { status: 403 };
    let real: string;
    try { real = realpathSync.native(candidate); } catch { return null; }
    if (!inside(real)) return { status: 403 };
    try { if (!statSync(real).isFile()) return null; } catch { return null; }
    return { status: 200, file: real };
  };

  const rel = decoded.replace(/^\/+/, "");
  if (rel !== "") {
    const segments = rel.split("/");
    if (segments.includes("..")) return { status: 403 };
    const candidate = resolve(root, join(...segments));
    const hit = check(candidate);
    if (hit) return hit;
    if (hit === null) {
      // Exists but is a directory, or does not exist: fall through to the SPA index.
      try {
        const real = realpathSync.native(candidate);
        if (!inside(real)) return { status: 403 };
      } catch { /* missing: SPA fallback */ }
    }
  }
  const index = check(join(root, "index.html"));
  return index ?? { status: 404 };
}
