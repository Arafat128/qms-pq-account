import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalJson, fromB64, fromUtf8, randomBytes, toB64, utf8, zeroize } from "./bytes.ts";
import { aesGcm } from "./envelope.ts";
import { WalletError, fail } from "./errors.ts";

/**
 * Encrypted sidecar records for app data that is private but not key material (activity, known recipients).
 * Each write uses a fresh HKDF salt and AES-GCM nonce under the vault's data key; the record name is bound as
 * associated data, so a record cannot be swapped for another one. Sidecars are not part of backups.
 */
const NAME = /^[a-z0-9:_-]{1,64}$/;
const MAX_BYTES = 512 * 1024;
interface Sealed { kind: "qms-pq-appdata"; v: 1; salt: string; iv: string; ct: string }

export const validAppDataName = (name: unknown): string => {
  if (typeof name !== "string" || !NAME.test(name)) return fail("INVALID_INPUT", "app data name must match [a-z0-9:_-]{1,64}");
  return name;
};

const aad = (name: string, salt: string, iv: string) => utf8(canonicalJson({ kind: "qms-pq-appdata", v: 1, name, salt, iv }));
const keyFor = (dek: Uint8Array, salt: Uint8Array, name: string) => hkdf(sha256, dek, salt, utf8("qms-pq-appdata/v1:" + name), 32);

export async function sealAppData(dek: Uint8Array, name: string, value: string): Promise<string> {
  const pt = utf8(value);
  if (pt.length > MAX_BYTES) fail("INVALID_INPUT", "app data too large");
  const salt = randomBytes(32), iv = randomBytes(12);
  const key = keyFor(dek, salt, name);
  try {
    const s = toB64(salt), i = toB64(iv);
    const ct = await aesGcm("encrypt", key, iv, pt, aad(name, s, i));
    return JSON.stringify({ kind: "qms-pq-appdata", v: 1, salt: s, iv: i, ct: toB64(ct) } satisfies Sealed);
  } finally { zeroize(key, pt); }
}

export async function openAppData(dek: Uint8Array, name: string, raw: string): Promise<string> {
  let r: Sealed;
  try { r = JSON.parse(raw) as Sealed; } catch { return fail("CORRUPTED", "app data record is not JSON"); }
  if (!r || r.kind !== "qms-pq-appdata" || r.v !== 1 || typeof r.salt !== "string" || typeof r.iv !== "string" || typeof r.ct !== "string") fail("CORRUPTED", "bad app data record");
  const salt = fromB64(r.salt), iv = fromB64(r.iv);
  if (salt.length !== 32 || iv.length !== 12) fail("CORRUPTED", "bad app data record");
  const key = keyFor(dek, salt, name);
  try {
    return fromUtf8(await aesGcm("decrypt", key, iv, fromB64(r.ct), aad(name, r.salt, r.iv)));
  } catch (e) {
    if (e instanceof WalletError) throw e;
    return fail("CORRUPTED", "app data record failed authentication");
  } finally { zeroize(key); }
}
