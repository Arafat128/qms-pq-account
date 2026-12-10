import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import {
  LMOTS, LMS, LMOTS_SHA256_N32_W4, LMS_SHA256_M32_H10, buildTree, encodePublicKey, lmsSignAt, lmsVerify,
  type LmsPublicKey,
} from "./lms.ts";

interface KeyFile { version: 1; lmsType: number; lmotsType: number; I: string; seed: string; root: string; testOnly: boolean }
interface StateFile { version: 1; root: string; next: number; signed: Record<string, string> }

function writeAtomic(path: string, data: string | Buffer, mode = 0o600): void {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w", mode);
  try { writeSync(fd, typeof data === "string" ? Buffer.from(data) : data); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
}

function withLock<T>(dir: string, fn: () => T): T {
  const lock = join(dir, "signer.lock");
  let fd: number;
  try { fd = openSync(lock, "wx"); } catch {
    throw new Error(`signer is locked (${lock}); another signer may be running. Remove the lock only if you are sure none is.`);
  }
  try { return fn(); } finally { closeSync(fd); unlinkSync(lock); }
}

export interface GenerateOptions { seed?: Buffer; I?: Buffer; testOnly?: boolean; force?: boolean }

export class LmsKeystore {
  readonly dir: string;
  private key: KeyFile;
  private tree: Buffer[];

  private constructor(dir: string, key: KeyFile, tree: Buffer[]) { this.dir = dir; this.key = key; this.tree = tree; }

  static generate(dir: string, opts: GenerateOptions = {}): LmsKeystore {
    mkdirSync(dir, { recursive: true });
    if (existsSync(join(dir, "key.json")) && !opts.force) throw new Error(`key already exists in ${dir}`);
    if (existsSync(join(dir, "state.json")) && !opts.testOnly) throw new Error(`state already exists in ${dir}; refusing to reset a live key's index`);
    const seed = opts.seed ?? randomBytes(32);
    const I = opts.I ?? randomBytes(16);
    const lp = LMS[LMS_SHA256_M32_H10], ot = LMOTS[LMOTS_SHA256_N32_W4];
    const T = buildTree(I, seed, lp, ot);
    const key: KeyFile = {
      version: 1, lmsType: lp.type, lmotsType: ot.type, I: I.toString("hex"), seed: seed.toString("hex"),
      root: T[1].toString("hex"), testOnly: !!opts.testOnly,
    };
    writeAtomic(join(dir, "tree.bin"), Buffer.concat(T.slice(1)), 0o644);
    writeAtomic(join(dir, "state.json"), JSON.stringify({ version: 1, root: key.root, next: 0, signed: {} } satisfies StateFile, null, 1));
    writeAtomic(join(dir, "key.json"), JSON.stringify(key, null, 1));
    return new LmsKeystore(dir, key, T);
  }

  static open(dir: string): LmsKeystore {
    const key: KeyFile = JSON.parse(readFileSync(join(dir, "key.json"), "utf8"));
    const raw = readFileSync(join(dir, "tree.bin"));
    const leaves = 1 << LMS[key.lmsType].h;
    if (raw.length !== 32 * (2 * leaves - 1)) throw new Error("tree.bin has the wrong size");
    const T: Buffer[] = new Array(2 * leaves);
    for (let r = 1; r < 2 * leaves; r++) T[r] = raw.subarray(32 * (r - 1), 32 * r);
    if (T[1].toString("hex") !== key.root) throw new Error("tree.bin root does not match key.json");
    return new LmsKeystore(dir, key, T);
  }

  get publicKey(): LmsPublicKey {
    return { lmsType: this.key.lmsType, lmotsType: this.key.lmotsType, I: Buffer.from(this.key.I, "hex"), root: Buffer.from(this.key.root, "hex") };
  }
  get publicKeyBytes(): Buffer { return encodePublicKey(this.publicKey); }
  get capacity(): number { return 1 << LMS[this.key.lmsType].h; }
  get testOnly(): boolean { return this.key.testOnly; }

  private readState(): StateFile {
    const s: StateFile = JSON.parse(readFileSync(join(this.dir, "state.json"), "utf8"));
    if (s.root !== this.key.root) throw new Error("state.json belongs to a different key");
    return s;
  }
  private writeState(s: StateFile): void { writeAtomic(join(this.dir, "state.json"), JSON.stringify(s, null, 1)); }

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
      this.writeState(s);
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
      if (prev === undefined) { s.signed[q] = msgHex; this.writeState(s); }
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
    const { sig } = lmsSignAt(Buffer.from(this.key.I, "hex"), Buffer.from(this.key.seed, "hex"), this.tree, q, msg, lp, ot, { grind });
    if (!lmsVerify(this.publicKey, msg, sig)) throw new Error("self-check failed: produced signature does not verify");
    return sig;
  }
}

export const testSeed = (label: string): Buffer => createHash("sha256").update(`qms-pq-account TEST ONLY ${label}`).digest();
