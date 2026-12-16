import { describe, expect, it } from "vitest";
import { getUserOperationHash } from "viem/account-abstraction";
import fc from "fast-check";
import { keccak256 } from "viem";
import { ENTRYPOINT_V07, PQ_ACCOUNT_FACTORY } from "../src/constants.ts";
import { PQ_ACCOUNT_CREATION_CODE, PQ_ACCOUNT_CREATION_CODE_HASH } from "../src/generated/pqaccount-creation-code.ts";
import { dummySignature, nonceForLeaf, predictAccountAddress, userOpHash, type UserOperationV07 } from "../src/userop.ts";
import { checkPassphrase } from "../src/passphrase.ts";

describe("UserOperation v0.7 hashing", () => {
  it("matches viem's independent implementation (property, with and without initCode)", () => {
    const hex = (n: number) => fc.uint8Array({ minLength: n, maxLength: n }).map((b) => ("0x" + Buffer.from(b).toString("hex")) as `0x${string}`);
    const u128 = fc.bigInt({ min: 0n, max: (1n << 128n) - 1n });
    fc.assert(fc.property(hex(20), fc.bigInt({ min: 0n, max: (1n << 256n) - 1n }), fc.boolean(), fc.uint8Array({ maxLength: 200 }), u128, u128, u128, u128, u128,
      (sender, nonce, deploy, cd, cgl, vgl, pvg, mf, mp) => {
        const op: UserOperationV07 = {
          sender, nonce, callData: ("0x" + Buffer.from(cd).toString("hex")) as `0x${string}`, callGasLimit: cgl, verificationGasLimit: vgl, preVerificationGas: pvg,
          maxFeePerGas: mf, maxPriorityFeePerGas: mp, signature: "0x",
          ...(deploy ? { factory: "0x63bc2009bf6bc07fdc1aeeae04ffbf827104d374" as const, factoryData: "0x1234" as const } : {}),
        };
        const theirs = getUserOperationHash({ chainId: 19480, entryPointAddress: ENTRYPOINT_V07, entryPointVersion: "0.7", userOperation: { ...op } as any });
        expect(userOpHash(op, 19480)).toBe(theirs);
      }), { numRuns: 200 });
  });

  it("binds the leaf into the nonce exactly like PQAccount.nonceForLeaf", () => {
    expect(nonceForLeaf(0n, 7)).toBe(7n << 64n);
    expect(nonceForLeaf(3n, 1023)).toBe(((3n << 32n) | 1023n) << 64n);
    const d = Buffer.from(dummySignature(9).slice(2), "hex");
    expect(d.length).toBe(2508);
    expect(d.readUInt32BE(0)).toBe(9); expect(d.readUInt32BE(4)).toBe(3); expect(d.readUInt32BE(2184)).toBe(6);
  });
});

describe("counterfactual address", () => {
  it("pins the PQAccountV2.1 factory and its creation code", () => {
    expect(PQ_ACCOUNT_FACTORY).toBe("0xE20D32B19767642988a5994EC2c72aC6C98d5D8a");
    expect(PQ_ACCOUNT_CREATION_CODE_HASH).toBe("0x05a718f1f4a80676138aae711c444f56d65dc3bd5e6a1ec48e91081ca75690c2");
    expect(keccak256(PQ_ACCOUNT_CREATION_CODE)).toBe(PQ_ACCOUNT_CREATION_CODE_HASH);
  });

  it("embedded creation code reproduces the live PQAccountV2.1 test account on QMS Testnet 2", () => {
    expect(predictAccountAddress("0xe7c552e2ebf9d50169fd481bf0ae9d35", "0x64ed38cee56adb46d543ead474f10f0420ea36d9d0b1161863adeeaaa8d79456", 50_000_000_000_000_000n, 0n))
      .toBe("0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a");
    expect(predictAccountAddress("0xe7c552e2ebf9d50169fd481bf0ae9d35", "0x64ed38cee56adb46d543ead474f10f0420ea36d9d0b1161863adeeaaa8d79456", 50_000_000_000_000_001n, 0n))
      .not.toBe("0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a");
  });
});

describe("passphrase policy", () => {
  it("rejects weak and accepts strong passphrases", () => {
    for (const p of ["", "short", "password1234", "Password123!", "aaaaaaaaaaaaaaaaaaaa", "abcdefghijklmnop", "123456789012345", "qwertyqwertyqwerty", " leading-space-Passphrase-77"]) {
      expect(checkPassphrase(p).ok, p).toBe(false);
    }
    for (const p of ["correct horse battery staple", "orbit-Lantern-47-quiet-Harbor", "Tr0ub4dor&3-zebra-Mosaic", "ঝড়-বৃষ্টি-নদী-পাহাড়-77"]) {
      expect(checkPassphrase(p).ok, p).toBe(true);
    }
    expect(checkPassphrase(123 as unknown as string).ok).toBe(false);
  });
});
