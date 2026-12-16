import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, ctEqual, readU32, u16, u32, u8 } from "./bytes.ts";

// RFC 8554 Leighton-Micali signatures, ported from signer/src/lms.ts to Uint8Array + @noble/hashes.
// Signing is deterministic: C is derived from the seed and message, so the same (leaf, message) always yields
// the same signature. Different messages on one leaf would leak the one-time key, which LeafStore prevents.

export const D_PBLC = 0x8080;
export const D_MESG = 0x8181;
export const D_LEAF = 0x8282;
export const D_INTR = 0x8383;

export interface LmotsParams { type: number; n: number; w: number; p: number; ls: number }
export interface LmsParams { type: number; m: number; h: number }

export const LMOTS: Readonly<Record<number, LmotsParams>> = {
  1: { type: 1, n: 32, w: 1, p: 265, ls: 7 },
  2: { type: 2, n: 32, w: 2, p: 133, ls: 6 },
  3: { type: 3, n: 32, w: 4, p: 67, ls: 4 },
  4: { type: 4, n: 32, w: 8, p: 34, ls: 0 },
};

export const LMS: Readonly<Record<number, LmsParams>> = {
  5: { type: 5, m: 32, h: 5 },
  6: { type: 6, m: 32, h: 10 },
  7: { type: 7, m: 32, h: 15 },
  8: { type: 8, m: 32, h: 20 },
  9: { type: 9, m: 32, h: 25 },
};

export const LMOTS_SHA256_N32_W4 = 3;
export const LMS_SHA256_M32_H10 = 6;
export const WALLET_LMS = LMS[LMS_SHA256_M32_H10];
export const WALLET_LMOTS = LMOTS[LMOTS_SHA256_N32_W4];
export const LEAVES = 1 << WALLET_LMS.h;

export const H = (...parts: Uint8Array[]): Uint8Array => sha256(concatBytes(...parts));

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
  const S = concatBytes(Q, u16(cksm(Q, ot)));
  return Array.from({ length: ot.p }, (_, i) => coef(S, i, ot.w));
}

export const verifySteps = (a: number[], ot: LmotsParams): number => a.reduce((s, ai) => s + ((1 << ot.w) - 1 - ai), 0);

function otsPrivateAt(I: Uint8Array, qb: Uint8Array, i: number, seed: Uint8Array): Uint8Array {
  const buf = concatBytes(I, qb, u16(i), u8(0xff), seed);
  const out = sha256(buf);
  buf.fill(0);
  return out;
}

/** Hash chain step j..to-1: tmp = H(I || q || i || j || tmp). One reusable 55-byte block. */
function chain(I: Uint8Array, qb: Uint8Array, i: number, start: Uint8Array, from: number, to: number, n: number): Uint8Array {
  const buf = new Uint8Array(16 + 4 + 2 + 1 + n);
  buf.set(I, 0); buf.set(qb, 16); buf.set(u16(i), 20);
  let tmp = start;
  for (let j = from; j < to; j++) {
    buf[22] = j;
    buf.set(tmp, 23);
    tmp = sha256(buf);
  }
  buf.fill(0);
  return tmp === start ? Uint8Array.from(start) : tmp;
}

export function otsPublicK(I: Uint8Array, q: number, seed: Uint8Array, ot: LmotsParams): Uint8Array {
  const qb = u32(q);
  const top = (1 << ot.w) - 1;
  const ys: Uint8Array[] = [];
  for (let i = 0; i < ot.p; i++) {
    const x = otsPrivateAt(I, qb, i, seed);
    ys.push(chain(I, qb, i, x, 0, top, ot.n));
    x.fill(0);
  }
  return H(I, qb, u16(D_PBLC), ...ys);
}

export const messageHashQ = (I: Uint8Array, q: number, C: Uint8Array, msg: Uint8Array): Uint8Array =>
  H(I, u32(q), u16(D_MESG), C, msg);

export function otsCandidateK(I: Uint8Array, q: number, C: Uint8Array, y: Uint8Array[], msg: Uint8Array, ot: LmotsParams): Uint8Array {
  const qb = u32(q);
  const top = (1 << ot.w) - 1;
  const a = digits(messageHashQ(I, q, C, msg), ot);
  const z = y.map((yi, i) => chain(I, qb, i, yi, a[i], top, ot.n));
  return H(I, qb, u16(D_PBLC), ...z);
}

/** Merkle tree as a flat array: node r (1-based) occupies bytes [32r, 32r+32). Node 0 is unused. */
export interface LmsTree { readonly h: number; readonly nodes: Uint8Array }

export const treeNode = (t: LmsTree, r: number): Uint8Array => t.nodes.subarray(32 * r, 32 * r + 32);
export const treeRoot = (t: LmsTree): Uint8Array => Uint8Array.from(treeNode(t, 1));

export function buildTree(I: Uint8Array, seed: Uint8Array, lp: LmsParams, ot: LmotsParams): LmsTree {
  const leaves = 1 << lp.h;
  const nodes = new Uint8Array(32 * 2 * leaves);
  for (let q = 0; q < leaves; q++) {
    const r = leaves + q;
    nodes.set(H(I, u32(r), u16(D_LEAF), otsPublicK(I, q, seed, ot)), 32 * r);
  }
  for (let r = leaves - 1; r >= 1; r--) {
    nodes.set(H(I, u32(r), u16(D_INTR), nodes.subarray(64 * r, 64 * r + 32), nodes.subarray(64 * r + 32, 64 * r + 64)), 32 * r);
  }
  return { h: lp.h, nodes };
}

export function authPath(t: LmsTree, q: number): Uint8Array[] {
  const path: Uint8Array[] = [];
  let r = (1 << t.h) + q;
  for (let i = 0; i < t.h; i++) { path.push(Uint8Array.from(treeNode(t, r ^ 1))); r >>= 1; }
  return path;
}

export interface LmsPublicKey { lmsType: number; lmotsType: number; I: Uint8Array; root: Uint8Array }

export const encodePublicKey = (pk: LmsPublicKey): Uint8Array => concatBytes(u32(pk.lmsType), u32(pk.lmotsType), pk.I, pk.root);

export function decodePublicKey(b: Uint8Array): LmsPublicKey {
  if (b.length !== 56) throw new Error("bad LMS public key length");
  return { lmsType: readU32(b, 0), lmotsType: readU32(b, 4), I: b.slice(8, 24), root: b.slice(24, 56) };
}

export const signatureLength = (lp: LmsParams, ot: LmotsParams): number => 4 + 4 + ot.n * (ot.p + 1) + 4 + lp.m * lp.h;
export const WALLET_SIG_LEN = signatureLength(WALLET_LMS, WALLET_LMOTS);

export function lmsVerify(pk: LmsPublicKey, msg: Uint8Array, sig: Uint8Array): boolean {
  const lp = LMS[pk.lmsType];
  const ot = LMOTS[pk.lmotsType];
  if (!lp || !ot || sig.length < 8 || pk.I.length !== 16 || pk.root.length !== 32) return false;
  const q = readU32(sig, 0);
  if (readU32(sig, 4) !== pk.lmotsType) return false;
  if (sig.length !== signatureLength(lp, ot)) return false;
  let o = 8;
  const C = sig.subarray(o, o + ot.n); o += ot.n;
  const y: Uint8Array[] = [];
  for (let i = 0; i < ot.p; i++) { y.push(sig.subarray(o, o + ot.n)); o += ot.n; }
  if (readU32(sig, o) !== pk.lmsType) return false;
  o += 4;
  if (q >= 1 << lp.h) return false;
  const Kc = otsCandidateK(pk.I, q, C, y, msg, ot);
  let node = (1 << lp.h) + q;
  let tmp = H(pk.I, u32(node), u16(D_LEAF), Kc);
  for (let i = 0; node > 1; i++) {
    const p = sig.subarray(o + 32 * i, o + 32 * (i + 1));
    tmp = node & 1 ? H(pk.I, u32(node >> 1), u16(D_INTR), p, tmp) : H(pk.I, u32(node >> 1), u16(D_INTR), tmp, p);
    node >>= 1;
  }
  return ctEqual(tmp, pk.root);
}

function lmsSigLenAt(sig: Uint8Array, o: number): number {
  const ot = LMOTS[readU32(sig, o + 4)];
  if (!ot) return -1;
  const lp = LMS[readU32(sig, o + 8 + ot.n * (ot.p + 1))];
  return lp ? signatureLength(lp, ot) : -1;
}

export function hssVerify(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean {
  if (pub.length !== 60 || sig.length < 4) return false;
  const L = readU32(pub, 0);
  const Nspk = readU32(sig, 0);
  if (Nspk !== L - 1) return false;
  let key = decodePublicKey(pub.subarray(4));
  let o = 4;
  for (let l = 0; l < Nspk; l++) {
    const len = lmsSigLenAt(sig, o);
    if (len < 0 || o + len + 56 > sig.length) return false;
    const s = sig.subarray(o, o + len); o += len;
    const next = sig.subarray(o, o + 56); o += 56;
    if (!lmsVerify(key, next, s)) return false;
    key = decodePublicKey(next);
  }
  return lmsVerify(key, msg, sig.subarray(o));
}

export const deriveC = (I: Uint8Array, q: number, seed: Uint8Array, msg: Uint8Array, ctr: number): Uint8Array =>
  H(I, u32(q), u16(0xfffd), u8(0xff), seed, msg, u32(ctr));

/**
 * Raw one-time signature at leaf q. Callers outside this module must go through LeafStore-guarded signing;
 * this function has no memory of which leaves were used.
 */
export function lmsSignAt(
  I: Uint8Array, seed: Uint8Array, tree: LmsTree, q: number, msg: Uint8Array, lp: LmsParams, ot: LmotsParams, grind = 1,
): Uint8Array {
  if (!Number.isInteger(q) || q < 0 || q >= 1 << lp.h) throw new Error("leaf index out of range");
  const tries = Math.max(1, Math.floor(grind));
  let best: { steps: number; C: Uint8Array } = { steps: Infinity, C: new Uint8Array(0) };
  for (let ctr = 0; ctr < tries; ctr++) {
    const C = deriveC(I, q, seed, msg, ctr);
    const steps = verifySteps(digits(messageHashQ(I, q, C, msg), ot), ot);
    if (steps < best.steps) best = { steps, C };
  }
  const qb = u32(q);
  const a = digits(messageHashQ(I, q, best.C, msg), ot);
  const y: Uint8Array[] = [];
  for (let i = 0; i < ot.p; i++) {
    const x = otsPrivateAt(I, qb, i, seed);
    y.push(chain(I, qb, i, x, 0, a[i], ot.n));
    x.fill(0);
  }
  return concatBytes(qb, u32(ot.type), best.C, ...y, u32(lp.type), ...authPath(tree, q));
}
