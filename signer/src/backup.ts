import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LmsKeystore } from "./keystore.ts";

// File layout: MAGIC | salt(16) | iv(12) | ciphertext | tag(16). Key: scrypt(passphrase, salt, N=2^17, r=8, p=1).
// The header is authenticated as AES-256-GCM additional data. tree.bin is public and rebuilt from the seed on restore.
const MAGIC = Buffer.from("QMSLMSB1");
const SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const FILES = ["key.json", "state.json", "state.log"] as const;
export const MIN_PASSPHRASE = 12;

interface Payload { version: 1; createdAt: string; files: Record<string, string> }

const deriveKey = (pass: string, salt: Buffer) => scryptSync(pass.normalize("NFKC"), salt, 32, SCRYPT);

export function createBackup(dir: string, passphrase: string): Buffer {
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`passphrase must be at least ${MIN_PASSPHRASE} characters`);
  const opened = LmsKeystore.open(dir);
  opened.status();
  const files: Record<string, string> = {};
  // Always archive a plaintext seed inside the passphrase-sealed backup, even if the live key.json is encrypted.
  files["key.json"] = JSON.stringify(opened.exportPlainKey(), null, 1);
  for (const f of FILES) if (f !== "key.json" && existsSync(join(dir, f))) files[f] = readFileSync(join(dir, f), "utf8");
  const plain = Buffer.from(JSON.stringify({ version: 1, createdAt: new Date().toISOString(), files } satisfies Payload));
  const salt = randomBytes(16), iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
  c.setAAD(Buffer.concat([MAGIC, salt, iv]));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, ct, c.getAuthTag()]);
}

export function decryptBackup(blob: Buffer, passphrase: string): Payload {
  if (blob.length < MAGIC.length + 44 || !blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not an LMS keystore backup");
  const salt = blob.subarray(8, 24), iv = blob.subarray(24, 36), ct = blob.subarray(36, -16), tag = blob.subarray(-16);
  const d = createDecipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
  d.setAAD(blob.subarray(0, 36));
  d.setAuthTag(tag);
  let plain: Buffer;
  try { plain = Buffer.concat([d.update(ct), d.final()]); } catch { throw new Error("wrong passphrase or corrupted backup"); }
  return JSON.parse(plain.toString("utf8")) as Payload;
}

/**
 * Restores into an empty directory. A backup is always older than the live key, so the leaf counter is moved
 * past every leaf that may have been used since: max(backup counter, minNext). Pass minNext from the chain.
 */
export function restoreBackup(blob: Buffer, passphrase: string, dir: string, minNext = 0): { next: number; backupNext: number; createdAt: string } {
  if (existsSync(join(dir, "key.json"))) throw new Error(`a key already exists in ${dir}; restore into an empty directory`);
  const p = decryptBackup(blob, passphrase);
  const key = JSON.parse(p.files["key.json"]);
  const state = JSON.parse(p.files["state.json"]);
  mkdirSync(dir, { recursive: true });
  const ks = LmsKeystore.generate(dir, { seed: Buffer.from(key.seed, "hex"), I: Buffer.from(key.I, "hex"), testOnly: key.testOnly, force: true });
  if (Buffer.from(ks.publicKey.root).toString("hex") !== key.root) throw new Error("restored key does not match its recorded root");
  const backupNext = Math.max(state.next, ...(p.files["state.log"] ?? "").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l).next as number));
  const next = ks.adoptState(state.signed ?? {}, Math.max(backupNext, minNext), p.files["state.log"] ?? "");
  return { next, backupNext, createdAt: p.createdAt };
}
