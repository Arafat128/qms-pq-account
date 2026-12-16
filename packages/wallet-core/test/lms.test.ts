import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { hexToBytes } from "../src/bytes.ts";
import { LMOTS, LMS, WALLET_LMOTS, WALLET_LMS, buildTree, encodePublicKey, hssVerify, lmsSignAt, lmsVerify, treeRoot } from "../src/lms.ts";
import * as ref from "../../../signer/src/lms.ts";

const v = JSON.parse(readFileSync(new URL("../../../signer/test/rfc8554-vectors.json", import.meta.url), "utf8"));

describe("RFC 8554 test vectors", () => {
  for (const tc of ["tc1", "tc2"]) {
    it(tc + " verifies and rejects a flipped bit", () => {
      const pub = hexToBytes(v[tc].pub), msg = hexToBytes(v[tc].msg), sig = hexToBytes(v[tc].sig);
      expect(hssVerify(pub, msg, sig)).toBe(true);
      const bad = sig.slice(); bad[bad.length - 40] ^= 1;
      expect(hssVerify(pub, msg, bad)).toBe(false);
      const badMsg = msg.slice(); badMsg[0] ^= 1;
      expect(hssVerify(pub, badMsg, sig)).toBe(false);
    });
  }
});

describe("port matches the existing Node signer byte for byte", () => {
  const seed = createHash("sha256").update("wallet-core cross-check").digest();
  const I = createHash("sha256").update("wallet-core cross-check I").digest().subarray(0, 16);
  const tree = buildTree(I, seed, WALLET_LMS, WALLET_LMOTS);
  const refTree = ref.buildTree(Buffer.from(I), Buffer.from(seed), ref.LMS[6], ref.LMOTS[3]);

  it("same root", () => {
    expect(Buffer.from(treeRoot(tree)).toString("hex")).toBe(refTree[1].toString("hex"));
  });

  it("same signatures (grind 256) and both verify", () => {
    const pk = { lmsType: 6, lmotsType: 3, I, root: treeRoot(tree) };
    for (const q of [0, 1, 511, 1023]) {
      const msg = createHash("sha256").update("m" + q).digest();
      const ours = lmsSignAt(I, seed, tree, q, msg, WALLET_LMS, WALLET_LMOTS, 256);
      const theirs = ref.lmsSignAt(Buffer.from(I), Buffer.from(seed), refTree, q, msg, ref.LMS[6], ref.LMOTS[3], { grind: 256 }).sig;
      expect(Buffer.from(ours).toString("hex")).toBe(theirs.toString("hex"));
      expect(lmsVerify(pk, msg, ours)).toBe(true);
      expect(ref.lmsVerify({ ...pk, I: Buffer.from(I), root: Buffer.from(pk.root) }, msg, Buffer.from(ours))).toBe(true);
      expect(ours.length).toBe(2508);
    }
    expect(encodePublicKey(pk).length).toBe(56);
  });

  it("rejects wrong message, wrong key and out-of-range leaves", () => {
    const pk = { lmsType: 6, lmotsType: 3, I, root: treeRoot(tree) };
    const msg = new Uint8Array(32).fill(7);
    const sig = lmsSignAt(I, seed, tree, 3, msg, WALLET_LMS, WALLET_LMOTS, 1);
    expect(lmsVerify(pk, new Uint8Array(32).fill(8), sig)).toBe(false);
    expect(lmsVerify({ ...pk, root: new Uint8Array(32) }, msg, sig)).toBe(false);
    expect(() => lmsSignAt(I, seed, tree, 1024, msg, WALLET_LMS, WALLET_LMOTS)).toThrow();
    expect(LMS[6].h).toBe(10); expect(LMOTS[3].w).toBe(4);
  });
});
