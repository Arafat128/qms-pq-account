import { argon2idAsync } from "@noble/hashes/argon2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalJson, fromB64, randomBytes, toB64, utf8, zeroize } from "./bytes.ts";
import { WalletError, fail } from "./errors.ts";
import { normalizePassphrase } from "./passphrase.ts";

export type EnvelopeFormat = "qms-pq-vault" | "qms-pq-backup";

export interface KdfParams { m: number; t: number; p: number }
/** Argon2id with 64 MiB, 3 passes (OWASP / RFC 9106 second recommended option). */
export const KDF_DEFAULT: KdfParams = { m: 65536, t: 3, p: 1 };
export const KDF_LIMITS = { mMin: 65536, mMax: 262144, tMin: 3, tMax: 12, pMin: 1, pMax: 4 } as const;
const MAX_CT_BYTES = 8 * 1024 * 1024;

export interface EnvelopeMeta { app: "qms-pq-wallet"; chainId: number; writeCounter: number; updatedAt: string }

export interface Envelope {
  format: EnvelopeFormat;
  v: 1;
  kdf: { alg: "argon2id"; version: 19; m: number; t: number; p: number; salt: string };
  wrap: { alg: "A256GCM"; iv: string; ct: string };
  data: { alg: "HKDF-SHA256/A256GCM"; salt: string; iv: string; ct: string };
  meta: EnvelopeMeta;
}

export function validateKdf(k: KdfParams): void {
  const L = KDF_LIMITS;
  for (const [n, v, lo, hi] of [["m", k.m, L.mMin, L.mMax], ["t", k.t, L.tMin, L.tMax], ["p", k.p, L.pMin, L.pMax]] as const) {
    if (!Number.isInteger(v) || v < lo || v > hi) fail("INVALID_INPUT", "argon2id " + n + " must be an integer in [" + lo + ", " + hi + "]");
  }
}

export async function aesGcm(mode: "encrypt" | "decrypt", key: Uint8Array, iv: Uint8Array, data: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto.subtle;
  const k = await subtle.importKey("raw", key as BufferSource, { name: "AES-GCM" }, false, [mode]);
  const params = { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad as BufferSource, tagLength: 128 };
  const out = mode === "encrypt" ? await subtle.encrypt(params, k, data as BufferSource) : await subtle.decrypt(params, k, data as BufferSource);
  return new Uint8Array(out);
}

/** Progress of one Argon2id run, from 0 to 1. */
export type KdfProgress = (fraction: number) => void;

async function deriveKek(pass: string, salt: Uint8Array, k: KdfParams, onProgress?: KdfProgress): Promise<Uint8Array> {
  validateKdf(k);
  const pw = utf8(normalizePassphrase(pass));
  try {
    return await argon2idAsync(pw, salt, { t: k.t, m: k.m, p: k.p, dkLen: 32, version: 0x13, maxmem: (k.m + 1024) * 1024, asyncTick: 25, ...(onProgress ? { onProgress } : {}) });
  } finally { zeroize(pw); }
}

const dataKey = (dek: Uint8Array, salt: Uint8Array, format: EnvelopeFormat) =>
  hkdf(sha256, dek, salt, utf8(format + "/data/v1"), 32);

const wrapAad = (e: Pick<Envelope, "format" | "v" | "kdf">) => utf8(canonicalJson({ format: e.format, v: e.v, kdf: e.kdf }));
const dataAad = (e: Omit<Envelope, "data">, d: Omit<Envelope["data"], "ct">) =>
  utf8(canonicalJson({ format: e.format, v: e.v, kdf: e.kdf, wrap: e.wrap, meta: e.meta, data: d }));

/** New envelope: fresh random DEK, Argon2id salt and wrap nonce. Returns the DEK for later re-encryption. */
export async function sealNew(format: EnvelopeFormat, pass: string, plaintext: Uint8Array, meta: EnvelopeMeta, kdf: KdfParams = KDF_DEFAULT, onProgress?: KdfProgress)
  : Promise<{ envelope: Envelope; dek: Uint8Array }> {
  const dek = randomBytes(32);
  const salt = randomBytes(32), iv = randomBytes(12);
  const head = { format, v: 1 as const, kdf: { alg: "argon2id" as const, version: 19 as const, m: kdf.m, t: kdf.t, p: kdf.p, salt: toB64(salt) } };
  const kek = await deriveKek(pass, salt, kdf, onProgress);
  let wrapped: Uint8Array;
  try { wrapped = await aesGcm("encrypt", kek, iv, dek, wrapAad(head)); } finally { zeroize(kek); }
  const envelope = await sealData({ ...head, wrap: { alg: "A256GCM", iv: toB64(iv), ct: toB64(wrapped) }, meta }, dek, plaintext);
  return { envelope, dek };
}

/** Re-encrypt the payload under an existing DEK. Every write gets a fresh HKDF salt (so a fresh AES key) and nonce. */
export async function sealData(head: Omit<Envelope, "data">, dek: Uint8Array, plaintext: Uint8Array): Promise<Envelope> {
  const salt = randomBytes(32), iv = randomBytes(12);
  const d = { alg: "HKDF-SHA256/A256GCM" as const, salt: toB64(salt), iv: toB64(iv) };
  const key = dataKey(dek, salt, head.format);
  try {
    const ct = await aesGcm("encrypt", key, iv, plaintext, dataAad(head, d));
    return { ...head, data: { ...d, ct: toB64(ct) } };
  } finally { zeroize(key); }
}

function b64Len(s: unknown, min: number, max = min): Uint8Array {
  if (typeof s !== "string") return fail("CORRUPTED", "envelope field is not a string");
  const b = fromB64(s);
  if (b.length < min || b.length > max) fail("CORRUPTED", "envelope field has the wrong length");
  return b;
}

/** Strict structural check. Throws CORRUPTED for anything that is not exactly our format. */
export function parseEnvelope(raw: string, format: EnvelopeFormat): Envelope {
  let e: any;
  try { e = JSON.parse(raw); } catch { return fail("CORRUPTED", "not a wallet file (invalid JSON)"); }
  const keys = (o: unknown, want: string[]) => o !== null && typeof o === "object" && !Array.isArray(o) &&
    Object.keys(o).sort().join(",") === [...want].sort().join(",");
  if (!keys(e, ["format", "v", "kdf", "wrap", "data", "meta"])) fail("CORRUPTED", "not a wallet file");
  if (e.format !== format) fail("CORRUPTED", "expected a " + format + " file, got " + String(e.format));
  if (e.v !== 1) fail("CORRUPTED", "unsupported " + format + " version " + String(e.v));
  if (!keys(e.kdf, ["alg", "version", "m", "t", "p", "salt"]) || e.kdf.alg !== "argon2id" || e.kdf.version !== 19) fail("CORRUPTED", "unsupported key derivation");
  try { validateKdf(e.kdf); } catch (err) { fail("CORRUPTED", "key derivation parameters out of policy: " + (err as Error).message); }
  if (!keys(e.wrap, ["alg", "iv", "ct"]) || e.wrap.alg !== "A256GCM") fail("CORRUPTED", "unsupported key wrap");
  if (!keys(e.data, ["alg", "salt", "iv", "ct"]) || e.data.alg !== "HKDF-SHA256/A256GCM") fail("CORRUPTED", "unsupported data encryption");
  if (!keys(e.meta, ["app", "chainId", "writeCounter", "updatedAt"]) || e.meta.app !== "qms-pq-wallet" || !Number.isInteger(e.meta.chainId) ||
    !Number.isInteger(e.meta.writeCounter) || e.meta.writeCounter < 0 || typeof e.meta.updatedAt !== "string") fail("CORRUPTED", "bad metadata");
  b64Len(e.kdf.salt, 16, 64); b64Len(e.wrap.iv, 12); b64Len(e.wrap.ct, 48);
  b64Len(e.data.salt, 32); b64Len(e.data.iv, 12); b64Len(e.data.ct, 16, MAX_CT_BYTES);
  return e as Envelope;
}

export async function unwrapDek(e: Envelope, pass: string, onProgress?: KdfProgress): Promise<Uint8Array> {
  const kek = await deriveKek(pass, fromB64(e.kdf.salt), e.kdf, onProgress);
  try {
    return await aesGcm("decrypt", kek, fromB64(e.wrap.iv), fromB64(e.wrap.ct), wrapAad(e));
  } catch {
    throw new WalletError("BAD_PASSPHRASE", "wrong passphrase, or the file was modified");
  } finally { zeroize(kek); }
}

export async function openData(e: Envelope, dek: Uint8Array): Promise<Uint8Array> {
  const salt = fromB64(e.data.salt);
  const key = dataKey(dek, salt, e.format);
  try {
    return await aesGcm("decrypt", key, fromB64(e.data.iv), fromB64(e.data.ct), dataAad(e, { alg: e.data.alg, salt: e.data.salt, iv: e.data.iv }));
  } catch {
    throw new WalletError("BAD_PASSPHRASE", "the encrypted data or its metadata was modified");
  } finally { zeroize(key); }
}

export async function openWithPass(raw: string, format: EnvelopeFormat, pass: string, onProgress?: KdfProgress): Promise<{ envelope: Envelope; dek: Uint8Array; plaintext: Uint8Array }> {
  const envelope = parseEnvelope(raw, format);
  const dek = await unwrapDek(envelope, pass, onProgress);
  try {
    return { envelope, dek, plaintext: await openData(envelope, dek) };
  } catch (err) { zeroize(dek); throw err; }
}

export const serializeEnvelope = (e: Envelope): string => JSON.stringify(e);
