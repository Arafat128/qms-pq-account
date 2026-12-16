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

const AMOUNT = /^(0|[1-9][0-9]{0,17})(\.[0-9]{1,18})?$/;

export function parseAmount(input: string, decimals = 18): bigint | null {
  const s = input.trim();
  if (!AMOUNT.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

export function formatUnits(wei: bigint, maxFraction = 6, decimals = 18): string {
  const neg = wei < 0n;
  const abs = neg ? -wei : wei;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0").slice(0, maxFraction).replace(/0+$/, "");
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

/**
 * Address poisoning: a different address whose first and last 4 hex characters match a known one. Wallets that show
 * shortened addresses make these look identical, so the review flags them.
 */
export function isLookalike(candidate: string, known: string[]): boolean {
  const c = candidate.toLowerCase();
  if (!HEX_ADDRESS.test(c)) return false;
  return known.some((k) => {
    const x = k.toLowerCase();
    return HEX_ADDRESS.test(x) && x !== c && x.slice(2, 6) === c.slice(2, 6) && x.slice(-4) === c.slice(-4);
  });
}
