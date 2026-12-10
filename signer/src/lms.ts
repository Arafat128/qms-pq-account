import { createHash } from "node:crypto";

export const D_PBLC = 0x8080;
export const D_MESG = 0x8181;
export const D_LEAF = 0x8282;
export const D_INTR = 0x8383;

export interface LmotsParams { type: number; n: number; w: number; p: number; ls: number }
export interface LmsParams { type: number; m: number; h: number }

export const LMOTS: Record<number, LmotsParams> = {
  1: { type: 1, n: 32, w: 1, p: 265, ls: 7 },
  2: { type: 2, n: 32, w: 2, p: 133, ls: 6 },
  3: { type: 3, n: 32, w: 4, p: 67, ls: 4 },
  4: { type: 4, n: 32, w: 8, p: 34, ls: 0 },
};

export const LMS: Record<number, LmsParams> = {
  5: { type: 5, m: 32, h: 5 },
  6: { type: 6, m: 32, h: 10 },
  7: { type: 7, m: 32, h: 15 },
  8: { type: 8, m: 32, h: 20 },
  9: { type: 9, m: 32, h: 25 },
};

export const LMOTS_SHA256_N32_W4 = 3;
export const LMS_SHA256_M32_H10 = 6;

export const u32 = (x: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(x >>> 0); return b; };
export const u16 = (x: number): Buffer => { const b = Buffer.alloc(2); b.writeUInt16BE(x); return b; };
export const u8 = (x: number): Buffer => Buffer.from([x & 0xff]);
export const H = (...parts: Uint8Array[]): Buffer => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

export function coef(S: Uint8Array, i: number, w: number): number {
  const perByte = 8 / w;
  return (S[Math.floor(i / perByte)] >> (8 - w * (i % perByte) - w)) & ((1 << w) - 1);
}

export function cksm(S: Uint8Array, ot: LmotsParams): number {
  let sum = 0;
  const max = (1 << ot.w) - 1;
  for (let i = 0; i < (ot.n * 8) / ot.w; i++) sum += max - coef(S, i, ot.w);
  return (sum << ot.ls) & 0xffff;
}

export function digits(Q: Uint8Array, ot: LmotsParams): number[] {
  const S = Buffer.concat([Q, u16(cksm(Q, ot))]);
  return Array.from({ length: ot.p }, (_, i) => coef(S, i, ot.w));
}

export const verifySteps = (a: number[], ot: LmotsParams): number =>
  a.reduce((s, ai) => s + ((1 << ot.w) - 1 - ai), 0);

export function otsPrivate(I: Buffer, q: number, seed: Buffer, ot: LmotsParams): Buffer[] {
  const qb = u32(q);
  return Array.from({ length: ot.p }, (_, i) => H(I, qb, u16(i), u8(0xff), seed));
}

function chain(I: Buffer, qb: Buffer, i: number, start: Buffer, from: number, to: number): Buffer {
  let tmp = start;
  const ib = u16(i);
  for (let j = from; j < to; j++) tmp = H(I, qb, ib, u8(j), tmp);
  return tmp;
}

export function otsPublicK(I: Buffer, q: number, seed: Buffer, ot: LmotsParams): Buffer {
  const qb = u32(q);
  const top = (1 << ot.w) - 1;
  const ys = otsPrivate(I, q, seed, ot).map((x, i) => chain(I, qb, i, x, 0, top));
  return H(I, qb, u16(D_PBLC), ...ys);
}

export function messageHashQ(I: Buffer, q: number, C: Buffer, msg: Uint8Array): Buffer {
  return H(I, u32(q), u16(D_MESG), C, msg);
}

export interface LmotsSig { type: number; C: Buffer; y: Buffer[] }

export function otsSign(I: Buffer, q: number, seed: Buffer, C: Buffer, msg: Uint8Array, ot: LmotsParams): LmotsSig {
  const qb = u32(q);
  const a = digits(messageHashQ(I, q, C, msg), ot);
  const y = otsPrivate(I, q, seed, ot).map((x, i) => chain(I, qb, i, x, 0, a[i]));
  return { type: ot.type, C, y };
}

export function otsCandidateK(I: Buffer, q: number, sig: LmotsSig, msg: Uint8Array, ot: LmotsParams): Buffer {
  const qb = u32(q);
  const top = (1 << ot.w) - 1;
  const a = digits(messageHashQ(I, q, sig.C, msg), ot);
  const z = sig.y.map((y, i) => chain(I, qb, i, y, a[i], top));
  return H(I, qb, u16(D_PBLC), ...z);
}

export function buildTree(I: Buffer, seed: Buffer, lp: LmsParams, ot: LmotsParams): Buffer[] {
  const leaves = 1 << lp.h;
  const T: Buffer[] = new Array(2 * leaves);
  for (let q = 0; q < leaves; q++) {
    const r = leaves + q;
    T[r] = H(I, u32(r), u16(D_LEAF), otsPublicK(I, q, seed, ot));
  }
  for (let r = leaves - 1; r >= 1; r--) T[r] = H(I, u32(r), u16(D_INTR), T[2 * r], T[2 * r + 1]);
  return T;
}

export function authPath(T: Buffer[], q: number, lp: LmsParams): Buffer[] {
  const path: Buffer[] = [];
  let r = (1 << lp.h) + q;
  for (let i = 0; i < lp.h; i++) { path.push(T[r ^ 1]); r >>= 1; }
  return path;
}

export interface LmsPublicKey { lmsType: number; lmotsType: number; I: Buffer; root: Buffer }

export const encodePublicKey = (pk: LmsPublicKey): Buffer =>
  Buffer.concat([u32(pk.lmsType), u32(pk.lmotsType), pk.I, pk.root]);

export function decodePublicKey(b: Buffer): LmsPublicKey {
  if (b.length !== 56) throw new Error("bad LMS public key length");
  return { lmsType: b.readUInt32BE(0), lmotsType: b.readUInt32BE(4), I: b.subarray(8, 24), root: b.subarray(24, 56) };
}

export function encodeSignature(q: number, ots: LmotsSig, lmsType: number, path: Buffer[]): Buffer {
  return Buffer.concat([u32(q), u32(ots.type), ots.C, ...ots.y, u32(lmsType), ...path]);
}

export function signatureLength(lp: LmsParams, ot: LmotsParams): number {
  return 4 + 4 + ot.n * (ot.p + 1) + 4 + lp.m * lp.h;
}

export function lmsVerify(pk: LmsPublicKey, msg: Uint8Array, sig: Buffer): boolean {
  const lp = LMS[pk.lmsType];
  const ot = LMOTS[pk.lmotsType];
  if (!lp || !ot || sig.length < 8) return false;
  const q = sig.readUInt32BE(0);
  if (sig.readUInt32BE(4) !== pk.lmotsType) return false;
  if (sig.length !== signatureLength(lp, ot)) return false;
  let o = 8;
  const C = sig.subarray(o, o + ot.n); o += ot.n;
  const y: Buffer[] = [];
  for (let i = 0; i < ot.p; i++) { y.push(sig.subarray(o, o + ot.n)); o += ot.n; }
  if (sig.readUInt32BE(o) !== pk.lmsType) return false;
  o += 4;
  if (q >= 1 << lp.h) return false;
  const Kc = otsCandidateK(pk.I, q, { type: ot.type, C, y }, msg, ot);
  let node = (1 << lp.h) + q;
  let tmp = H(pk.I, u32(node), u16(D_LEAF), Kc);
  for (let i = 0; node > 1; i++) {
    const p = sig.subarray(o + 32 * i, o + 32 * (i + 1));
    tmp = node & 1 ? H(pk.I, u32(node >> 1), u16(D_INTR), p, tmp) : H(pk.I, u32(node >> 1), u16(D_INTR), tmp, p);
    node >>= 1;
  }
  return tmp.equals(pk.root);
}

export function hssVerify(pub: Buffer, msg: Uint8Array, sig: Buffer): boolean {
  const L = pub.readUInt32BE(0);
  const Nspk = sig.readUInt32BE(0);
  if (Nspk !== L - 1) return false;
  let key = decodePublicKey(pub.subarray(4));
  let o = 4;
  for (let l = 0; l < Nspk; l++) {
    const len = lmsSigLenAt(sig, o);
    const s = sig.subarray(o, o + len); o += len;
    const next = sig.subarray(o, o + 56); o += 56;
    if (!lmsVerify(key, next, s)) return false;
    key = decodePublicKey(next);
  }
  return lmsVerify(key, msg, sig.subarray(o));
}

function lmsSigLenAt(sig: Buffer, o: number): number {
  const ot = LMOTS[sig.readUInt32BE(o + 4)];
  const lmsType = sig.readUInt32BE(o + 8 + ot.n * (ot.p + 1));
  return signatureLength(LMS[lmsType], ot);
}

export function deriveC(I: Buffer, q: number, seed: Buffer, msg: Uint8Array, ctr: number): Buffer {
  return H(I, u32(q), u16(0xfffd), u8(0xff), seed, msg, u32(ctr));
}

export interface SignOptions { grind?: number }

export function lmsSignAt(
  I: Buffer, seed: Buffer, tree: Buffer[], q: number, msg: Uint8Array,
  lp: LmsParams, ot: LmotsParams, opts: SignOptions = {},
): { sig: Buffer; steps: number; ctr: number } {
  const tries = Math.max(1, opts.grind ?? 1);
  let best: { ctr: number; steps: number; C: Buffer } = { ctr: 0, steps: Infinity, C: Buffer.alloc(0) };
  for (let ctr = 0; ctr < tries; ctr++) {
    const C = deriveC(I, q, seed, msg, ctr);
    const steps = verifySteps(digits(messageHashQ(I, q, C, msg), ot), ot);
    if (steps < best.steps) best = { ctr, steps, C };
  }
  const ots = otsSign(I, q, seed, best.C, msg, ot);
  return { sig: encodeSignature(q, ots, lp.type, authPath(tree, q, lp)), steps: best.steps, ctr: best.ctr };
}
