import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LMOTS, LMS, buildTree, decodePublicKey, encodePublicKey, hssVerify, lmsSignAt, lmsVerify,
} from "../src/lms.ts";

const v = JSON.parse(readFileSync(new URL("./rfc8554-vectors.json", import.meta.url), "utf8"));
const hex = (s: string) => Buffer.from(s, "hex");

for (const tc of ["tc1", "tc2"]) {
  test(`RFC 8554 ${tc}: HSS signature verifies`, () => {
    assert.equal(hssVerify(hex(v[tc].pub), hex(v[tc].msg), hex(v[tc].sig)), true);
  });
  test(`RFC 8554 ${tc}: flipped message bit is rejected`, () => {
    const m = hex(v[tc].msg); m[0] ^= 1;
    assert.equal(hssVerify(hex(v[tc].pub), m, hex(v[tc].sig)), false);
  });
}

test("RFC 8554 tc2: Appendix A keygen reproduces top-level H10/W4 public key", () => {
  const I = hex(v.tc2.I1), seed = hex(v.tc2.seed1);
  const T = buildTree(I, seed, LMS[6], LMOTS[3]);
  const pk = encodePublicKey({ lmsType: 6, lmotsType: 3, I, root: T[1] });
  assert.equal(pk.toString("hex"), v.tc2.pub.slice(8));
});

test("RFC 8554 tc2: Appendix A keygen reproduces second-level H5/W8 public key", () => {
  const I = hex(v.tc2.I2), seed = hex(v.tc2.seed2);
  const T = buildTree(I, seed, LMS[5], LMOTS[4]);
  const pk = encodePublicKey({ lmsType: 5, lmotsType: 4, I, root: T[1] });
  const sig = hex(v.tc2.sig);
  const pub1 = sig.subarray(4 + 2508, 4 + 2508 + 56);
  assert.equal(pk.toString("hex"), pub1.toString("hex"));
});

test("RFC 8554 tc2: our signer's H10/W4 signature with the RFC key verifies, and the RFC's q=3 auth path matches ours", () => {
  const I = hex(v.tc2.I1), seed = hex(v.tc2.seed1);
  const T = buildTree(I, seed, LMS[6], LMOTS[3]);
  const pk = decodePublicKey(hex(v.tc2.pub).subarray(4));
  const msg = Buffer.from("qms-pq-account");
  const { sig } = lmsSignAt(I, seed, T, 3, msg, LMS[6], LMOTS[3], { grind: 8 });
  assert.equal(lmsVerify(pk, msg, sig), true);
  const rfcTop = hex(v.tc2.sig).subarray(4, 4 + 2508);
  assert.equal(sig.subarray(2184).toString("hex"), rfcTop.subarray(2184).toString("hex"));
});

test("RFC 8554 tc2: signing the RFC message with the RFC's C at q=3 reproduces the RFC LMOTS signature byte-for-byte", async () => {
  const { otsSign, encodeSignature, authPath } = await import("../src/lms.ts");
  const I = hex(v.tc2.I1), seed = hex(v.tc2.seed1);
  const rfcSig = hex(v.tc2.sig);
  const rfcTop = rfcSig.subarray(4, 4 + 2508);
  const signedMsg = rfcSig.subarray(4 + 2508, 4 + 2508 + 56);
  const C = rfcTop.subarray(8, 40);
  const T = buildTree(I, seed, LMS[6], LMOTS[3]);
  const ours = encodeSignature(3, otsSign(I, 3, seed, Buffer.from(C), signedMsg, LMOTS[3]), 6, authPath(T, 3, LMS[6]));
  assert.equal(ours.toString("hex"), rfcTop.toString("hex"));
});
