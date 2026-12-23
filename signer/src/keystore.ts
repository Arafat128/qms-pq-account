import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, createHash, createCipheriv, createDecipheriv, scryptSync } from "node:crypto";
import {
  LMOTS, LMS, LMOTS_SHA256_N32_W4, LMS_SHA256_M32_H10, buildTree, encodePublicKey, lmsSignAt, lmsVerify,
  type LmsPublicKey,
} from "./lms.ts";

interface KeyFileV1 { version: 1; lmsType: number; lmotsType: number; I: string; seed: string; root: string; testOnly: boolean }
interface KeyFileV2 {
  version: 2; lmsType: number; lmotsType: number; I: string; root: string; testOnly: boolean;
  kdf: "scrypt"; salt: string; iv: string; tag: string; seedEnc: string;
}
type KeyFile = KeyFileV1 | KeyFileV2;
interface StateFile { version: 1; root: string; next: number; signed: Record<string, string> }

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const MIN_KEYSTORE_PASSPHRASE = 12;
export const KEYSTORE_PASSPHRASE_ENV = "LMS_KEYSTORE_PASSPHRASE";

function writeAtomic(path: string, data: string | Buffer, mode = 0o600): void {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w", mode);
  try { writeSync(fd, typeof data === "string" ? Buffer.from(data) : data); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  try { chmodSync(path, mode); } catch { /* best-effort on platforms that ignore mode */ }
}

function hardenDir(dir: string): void {
  try { chmodSync(dir, 0o700); } catch { /* best-effort */ }
  for (const f of ["key.json", "tree.bin", "state.json", "state.log"]) {
    const p = join(dir, f);
    if (existsSync(p)) try { chmodSync(p, 0o600); } catch { /* best-effort */ }
  }
}

function passphraseFrom(opts?: { passphrase?: string }): string | undefined {
  const p = opts?.passphrase ?? process.env[KEYSTORE_PASSPHRASE_ENV];
  return p && p.length ? p : undefined;
}

function encryptSeed(seed: Buffer, passphrase: string): Pick<KeyFileV2, "kdf" | "salt" | "iv" | "tag" | "seedEnc"> {
  if (passphrase.length < MIN_KEYSTORE_PASSPHRASE) throw new Error(`keystore passphrase must be at least ${MIN_KEYSTORE_PASSPHRASE} characters`);
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = scryptSync(passphrase.normalize("NFKC"), salt, 32, SCRYPT);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(seed), c.final()]);
  return { kdf: "scrypt", salt: salt.toString("hex"), iv: iv.toString("hex"), tag: c.getAuthTag().toString("hex"), seedEnc: ct.toString("hex") };
}

function decryptSeed(file: KeyFileV2, passphrase: string): Buffer {
  const key = scryptSync(passphrase.normalize("NFKC"), Buffer.from(file.salt, "hex"), 32, SCRYPT);
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(file.iv, "hex"));
  d.setAuthTag(Buffer.from(file.tag, "hex"));
  try { return Buffer.concat([d.update(Buffer.from(file.seedEnc, "hex")), d.final()]); }
  catch { throw new Error("wrong keystore passphrase or corrupted key.json"); }
}

interface LogEntry { at: string; next: number; leaf?: number; msg?: string; restored?: boolean }

/** Append one line and fsync it. The log is never rewritten, so it survives a restored or rolled-back state.json. */
function appendDurable(path: string, line: string): void {
  const fd = openSync(path, "a", 0o600);
  try { writeSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
}

function readLog(path: string): LogEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as LogEntry);
}

function withLock<T>(dir: string, fn: () => T): T {
  const lock = join(dir, "signer.lock");
  let fd: number;
  try { fd = openSync(lock, "wx"); } catch {
    throw new Error(`signer is locked (${lock}); another signer may be running. Remove the lock only if you are sure none is.`);
  }
  try { return fn(); } finally { closeSync(fd); unlinkSync(lock); }
}

export interface GenerateOptions { seed?: Buffer; I?: Buffer; testOnly?: boolean; force?: boolean; passphrase?: string }

export class LmsKeystore {
  readonly dir: string;
  private key: KeyFile;
  private seed: Buffer;
  private tree: Buffer[];

  private constructor(dir: string, key: KeyFile, seed: Buffer, tree: Buffer[]) { this.dir = dir; this.key = key; this.seed = seed; this.tree = tree; }

  static generate(dir: string, opts: GenerateOptions = {}): LmsKeystore {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (existsSync(join(dir, "key.json")) && !opts.force) throw new Error(`key already exists in ${dir}`);
    if (existsSync(join(dir, "state.json")) && !opts.testOnly) throw new Error(`state already exists in ${dir}; refusing to reset a live key's index`);
    const seed = opts.seed ?? randomBytes(32);
    const I = opts.I ?? randomBytes(16);
    const lp = LMS[LMS_SHA256_M32_H10], ot = LMOTS[LMOTS_SHA256_N32_W4];
    const T = buildTree(I, seed, lp, ot);
    const pass = opts.testOnly ? undefined : passphraseFrom(opts);
    const base = { lmsType: lp.type, lmotsType: ot.type, I: I.toString("hex"), root: T[1].toString("hex"), testOnly: !!opts.testOnly };
    const key: KeyFile = pass
      ? { version: 2, ...base, ...encryptSeed(seed, pass) }
      : { version: 1, ...base, seed: seed.toString("hex") };
    writeAtomic(join(dir, "tree.bin"), Buffer.concat(T.slice(1)), 0o600);
    writeAtomic(join(dir, "state.json"), JSON.stringify({ version: 1, root: key.root, next: 0, signed: {} } satisfies StateFile, null, 1));
    writeAtomic(join(dir, "key.json"), JSON.stringify(key, null, 1));
    hardenDir(dir);
    return new LmsKeystore(dir, key, seed, T);
  }

  static open(dir: string, opts: { passphrase?: string } = {}): LmsKeystore {
    const key: KeyFile = JSON.parse(readFileSync(join(dir, "key.json"), "utf8"));
    let seed: Buffer;
    if (key.version === 2) {
      const pass = passphraseFrom(opts);
      if (!pass) throw new Error(`encrypted keystore requires ${KEYSTORE_PASSPHRASE_ENV} or an explicit passphrase`);
      seed = decryptSeed(key, pass);
    } else if (key.version === 1 && typeof key.seed === "string") {
      seed = Buffer.from(key.seed, "hex");
    } else {
      throw new Error("unsupported key.json format");
    }
    const raw = readFileSync(join(dir, "tree.bin"));
    const leaves = 1 << LMS[key.lmsType].h;
    if (raw.length !== 32 * (2 * leaves - 1)) throw new Error("tree.bin has the wrong size");
    const T: Buffer[] = new Array(2 * leaves);
    for (let r = 1; r < 2 * leaves; r++) T[r] = raw.subarray(32 * (r - 1), 32 * r);
    if (T[1].toString("hex") !== key.root) throw new Error("tree.bin root does not match key.json");
    hardenDir(dir);
    return new LmsKeystore(dir, key, seed, T);
  }

  /** Plaintext key.json payload for encrypted backups. Never write this to a live key directory. */
  exportPlainKey(): KeyFileV1 {
    return {
      version: 1, lmsType: this.key.lmsType, lmotsType: this.key.lmotsType, I: this.key.I,
      seed: this.seed.toString("hex"), root: this.key.root, testOnly: this.key.testOnly,
    };
  }

  get publicKey(): LmsPublicKey {
    return { lmsType: this.key.lmsType, lmotsType: this.key.lmotsType, I: Buffer.from(this.key.I, "hex"), root: Buffer.from(this.key.root, "hex") };
  }
  get publicKeyBytes(): Buffer { return encodePublicKey(this.publicKey); }
  get capacity(): number { return 1 << LMS[this.key.lmsType].h; }
  get testOnly(): boolean { return this.key.testOnly; }
  get encryptedAtRest(): boolean { return this.key.version === 2; }

  private logPaths(): string[] {
    const paths = [join(this.dir, "state.log")];
    const mirror = process.env.LMS_STATE_BACKUP_DIR;
    if (mirror) { mkdirSync(mirror, { recursive: true }); paths.push(join(mirror, `${this.key.root.slice(0, 16)}.state.log`)); }
    return paths;
  }

  /** Highest leaf counter ever recorded in any append-only log (local or mirror). */
  logHighWater(): number {
    return Math.max(0, ...this.logPaths().flatMap((p) => readLog(p).map((e) => e.next)));
  }

  private readState(): StateFile {
    const s: StateFile = JSON.parse(readFileSync(join(this.dir, "state.json"), "utf8"));
    if (s.root !== this.key.root) throw new Error("state.json belongs to a different key");
    const high = this.logHighWater();
    if (s.next < high) {
      throw new Error(`state rollback detected: state.json says next leaf ${s.next}, but the append-only log reached ${high}. Run restore-state before signing.`);
    }
    return s;
  }

  private writeState(s: StateFile, entry: Omit<LogEntry, "at" | "next"> = {}): void {
    const line = JSON.stringify({ at: new Date().toISOString(), next: s.next, ...entry }) + "\n";
    for (const p of this.logPaths()) appendDurable(p, line);
    writeAtomic(join(this.dir, "state.json"), JSON.stringify(s, null, 1));
  }

  /** Rebuild state.json from the append-only logs after a rollback (e.g. a restored backup). */
  restoreFromLog(): { next: number; signed: number } {
    return withLock(this.dir, () => {
      const entries = this.logPaths().flatMap((p) => readLog(p));
      const p = join(this.dir, "state.json");
      const cur: StateFile = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : { version: 1, root: this.key.root, next: 0, signed: {} };
      const s: StateFile = { version: 1, root: this.key.root, next: Math.max(cur.next, ...entries.map((e) => e.next)), signed: { ...cur.signed } };
      for (const e of entries) if (e.leaf !== undefined && e.msg) s.signed[e.leaf] = e.msg;
      writeAtomic(p, JSON.stringify(s, null, 1));
      return { next: s.next, signed: Object.keys(s.signed).length };
    });
  }

  /** Used only by backup restore on a freshly generated directory: install the recorded history and a counter that only moves forward. */
  adoptState(signed: Record<string, string>, next: number, log: string): number {
    return withLock(this.dir, () => {
      const cur: StateFile = JSON.parse(readFileSync(join(this.dir, "state.json"), "utf8"));
      if (cur.next !== 0 || Object.keys(cur.signed).length || existsSync(join(this.dir, "state.log"))) throw new Error("adoptState only applies to a fresh key directory");
      if (!Number.isInteger(next) || next < 0 || next > this.capacity) throw new Error("invalid leaf counter");
      if (log) appendDurable(join(this.dir, "state.log"), log.endsWith("\n") ? log : log + "\n");
      const s: StateFile = { version: 1, root: this.key.root, next: Math.max(next, this.logHighWater()), signed: { ...signed } };
      this.writeState(s, { restored: true });
      return s.next;
    });
  }

  status(): { next: number; remaining: number; capacity: number } {
    const s = this.readState();
    return { next: s.next, remaining: this.capacity - s.next, capacity: this.capacity };
  }

  reserve(): number {
    return withLock(this.dir, () => {
      const s = this.readState();
      if (s.next >= this.capacity) throw new Error("LMS key exhausted: all one-time leaves are used; rotate the account key");
      const q = s.next;
      s.next = q + 1;
      this.writeState(s, { leaf: q });
      return q;
    });
  }

  sign(q: number, msg: Uint8Array, grind = 256): Buffer {
    const msgHex = Buffer.from(msg).toString("hex");
    withLock(this.dir, () => {
      const s = this.readState();
      if (!Number.isInteger(q) || q < 0 || q >= s.next) throw new Error(`leaf ${q} was not reserved`);
      const prev = s.signed[q];
      if (prev !== undefined && prev !== msgHex) throw new Error(`leaf ${q} already signed a different message; refusing to reuse a one-time key`);
      if (prev === undefined) { s.signed[q] = msgHex; this.writeState(s, { leaf: q, msg: msgHex }); }
    });
    return this.compute(q, msg, grind);
  }

  signNext(msg: Uint8Array, grind = 256): { q: number; sig: Buffer } {
    const q = this.reserve();
    return { q, sig: this.sign(q, msg, grind) };
  }

  signUnmanaged(q: number, msg: Uint8Array, grind = 1): Buffer {
    if (!this.key.testOnly) throw new Error("unmanaged signing is only allowed for test-only keys");
    return this.compute(q, msg, grind);
  }

  private compute(q: number, msg: Uint8Array, grind: number): Buffer {
    const lp = LMS[this.key.lmsType], ot = LMOTS[this.key.lmotsType];
    const { sig } = lmsSignAt(Buffer.from(this.key.I, "hex"), this.seed, this.tree, q, msg, lp, ot, { grind });
    if (!lmsVerify(this.publicKey, msg, sig)) throw new Error("self-check failed: produced signature does not verify");
    return sig;
  }
}

export const testSeed = (label: string): Buffer => createHash("sha256").update(`qms-pq-account TEST ONLY ${label}`).digest();
