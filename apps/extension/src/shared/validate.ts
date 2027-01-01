import { keccak_256 } from "@noble/hashes/sha3";
import { utf8ToBytes, bytesToHex } from "@noble/hashes/utils";

export type Hex = `0x${string}`;
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = "0x0000000000000000000000000000000000000000";

export function toChecksumAddress(address: string): Hex {
  if (!HEX_ADDRESS.test(address)) throw new Error("not an address");
  const lower = address.slice(2).toLowerCase();
  const hash = bytesToHex(keccak_256(utf8ToBytes(lower)));
  let out = "0x";
  for (let i = 0; i < 40; i++) {
    const ch = lower[i]!;
    out += parseInt(hash[i]!, 16) >= 8 ? ch.toUpperCase() : ch;
  }
  return out as Hex;
}

export type AddressCheck = { ok: true; address: Hex } | { ok: false; error: string };

export function validateAddress(input: string): AddressCheck {
  const s = input.trim();
  if (!HEX_ADDRESS.test(s)) return { ok: false, error: "Enter a 0x address with 40 hex characters" };
  if (s.toLowerCase() === ZERO) return { ok: false, error: "The zero address can't receive funds" };
  const body = s.slice(2);
  const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
  const checksummed = toChecksumAddress(s);
  if (mixed && checksummed !== s) return { ok: false, error: "Checksum mismatch. This address may contain a typo" };
  return { ok: true, address: checksummed };
}

/** Wallet-owned token contracts are normalized; user-typed recipients still use validateAddress directly. */
export function validateTokenAddress(input: string): AddressCheck {
  return validateAddress(input.toLowerCase());
}

const AMOUNT = /^(0|[1-9][0-9]{0,17})(\.[0-9]{1,18})?$/;

export function parseAmount(input: string, decimals = 18): bigint | null {
  const s = input.trim();
  if (!AMOUNT.test(s)) return null;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) return null;
  return BigInt(whole!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

export function formatUnits(wei: bigint, maxFraction = 6, decimals = 18): string {
  const neg = wei < 0n;
  const abs = neg ? -wei : wei;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const fullFrac = (abs % base).toString().padStart(decimals, "0");
  let frac = fullFrac.slice(0, maxFraction).replace(/0+$/, "");
  // Never hide non-zero digits past maxFraction (e.g. 1.00000001 WBTC must not show as "1").
  if (abs > 0n && /[1-9]/.test(fullFrac.slice(maxFraction))) frac = fullFrac.replace(/0+$/, "");
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + wholeStr + (frac ? "." + frac : "");
}


/**
 * Compact display formatter for Home balance and token rows:
 * - Truncates (never rounds up) to at most maxFraction decimals (default 6).
 * - Never hides a nonzero balance: tiny positive amounts below 10^-maxFraction display as "<0.000001".
 * - Use formatUnits(..., decimals, decimals) for exact values (Send, Max, Review, tooltips, copy).
 */
export function formatCompactUnits(wei: bigint, maxFraction = 6, decimals = 18): string {
  const neg = wei < 0n;
  const abs = neg ? -wei : wei;
  if (abs === 0n) return "0";
  const shownDecimals = Math.max(0, Math.min(maxFraction, decimals));
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const fullFrac = (abs % base).toString().padStart(decimals, "0");
  const frac = fullFrac.slice(0, shownDecimals).replace(/0+$/, "");
  if (whole === 0n && !frac) {
    if (shownDecimals === 0) return (neg ? "-" : "") + "<1";
    return (neg ? "-" : "") + "<0." + "0".repeat(shownDecimals - 1) + "1";
  }
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + wholeStr + (frac ? "." + frac : "");
}

export type UrlCheck = { ok: true; url: string; pattern: string } | { ok: false; error: string };
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

export function validateServiceUrl(input: string): UrlCheck {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return { ok: false, error: "Enter a full URL, for example https://rpc.example.org" };
  }
  if (u.username || u.password) return { ok: false, error: "URLs with credentials are not allowed" };
  if (u.protocol === "http:" && !LOCAL_HOSTS.has(u.hostname)) return { ok: false, error: "Use https, or http only for this computer (127.0.0.1)" };
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, error: "Only http(s) URLs are supported" };
  if (u.search || u.hash) return { ok: false, error: "Remove the query string or fragment" };
  const url = u.origin + (u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, ""));
  if (url.length > 200) return { ok: false, error: "URL is too long" };
  return { ok: true, url, pattern: `${u.protocol}//${u.hostname}/*` };
}

export const shortAddress = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
export const shortHash = (h: string) => (h.length > 18 ? `${h.slice(0, 10)}…${h.slice(-6)}` : h);
export const chunkAddress = (a: string) => [a.slice(0, 2), ...(a.slice(2).match(/.{1,4}/g) ?? [])];

/** Edit distance (Levenshtein) between two strings, stopping early once it exceeds max. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur: number[] = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1));
      if ((cur[j] ?? 0) < rowMin) rowMin = cur[j] ?? 0;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length] ?? max + 1;
}

const commonPrefix = (a: string, b: string) => { let n = 0; while (n < a.length && a.charAt(n) === b.charAt(n)) n++; return n; };

/**
 * Address poisoning: a different address that looks like a known one. Flagged when, against any known address:
 * - the first and last 4 hex characters match (shortened display),
 * - the first 6 and last 6 match, or together at least 10 characters match (e.g. 5 + 5, 4 + 6),
 * - the first 8 or the last 8 match,
 * - at most 4 characters differ (edit distance), which catches a small change anywhere, including swapped characters.
 */
export function isLookalike(candidate: string, known: string[]): boolean {
  const c0 = candidate.toLowerCase();
  if (!HEX_ADDRESS.test(c0)) return false;
  const c = c0.slice(2);
  return known.some((k0) => {
    const x0 = k0.toLowerCase();
    if (!HEX_ADDRESS.test(x0) || x0 === c0) return false;
    const x = x0.slice(2);
    const p = commonPrefix(c, x);
    const s = commonPrefix([...c].reverse().join(""), [...x].reverse().join(""));
    if (p >= 4 && s >= 4) return true;
    if (p >= 8 || s >= 8) return true;
    if (p >= 2 && s >= 2 && p + s >= 10) return true;
    return editDistance(c, x, 4) <= 4;
  });
}
