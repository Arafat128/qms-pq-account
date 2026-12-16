import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { encodeFunctionData, toBytes, toHex, type Address, type Hex } from "viem";
import { ACCOUNT_ABI, bundleGasFigures, bundlerTxGasBound, dummySignature, fitEip7623Floor, handleOpsCalldata as handleOps, nonceForLeaf, type UserOperationV07 } from "../src/userop.ts";
import { BUNDLER_EXECUTOR_GAS_MULTIPLIER as MULT, MAX_GAS_PER_OP } from "../src/constants.ts";
import { WALLET_SIG_LEN } from "../src/lms.ts";
import { MemoryStorage } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

const RUNS = Number(process.env.R4_RUNS ?? 400);
/** Alto 0.0.21 executor/utils.js calculateAA95GasFloor (one v0.7 op, no paymaster) x scaleBigIntByPercent: the bundle tx gasLimit. */
const altoGasLimit = (op: UserOperationV07, ben: Address, mult = MULT): bigint => {
  const cost = toBytes(handleOps(op, ben)).reduce((s, b) => s + (b === 0 ? 4 : 16), 0);
  return ((((op.callGasLimit + 10_000n) * 64n) / 63n + op.verificationGasLimit + 30_000n + BigInt(cost)) * mult) / 100n;
};
/** EIP-7623: 21000 + 10 x (zero bytes + 4 x non-zero bytes). */
const floor7623 = (data: Hex): bigint => { let t = 0n; for (const b of toBytes(data)) t += b === 0 ? 1n : 4n; return 21_000n + 10n * t; };

const bytes = (len: number, zeroPermille: number, seed: number): Uint8Array => {
  let s = seed >>> 0 || 1; const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; out[i] = (s % 1000) < zeroPermille ? 0 : 1 + ((s >>> 10) % 255); }
  return out;
};
const shape = fc.record({
  len: fc.integer({ min: 0, max: 100_000 }), zp: fc.oneof(fc.constant(0), fc.constant(500), fc.constant(1000), fc.integer({ min: 0, max: 1000 })), seed: fc.integer(),
  q: fc.integer({ min: 0, max: 1023 }), realQ: fc.integer({ min: 0, max: 1023 }), cgl: fc.bigInt({ min: 21_000n, max: 2_000_000n }), vgl: fc.bigInt({ min: 320_000n, max: 4_500_000n }),
  sigZp: fc.integer({ min: 0, max: 1000 }), sigSeed: fc.integer(), ben: fc.integer({ min: 0, max: 1000 }), benSeed: fc.integer(),
});
type Shape = { len: number; zp: number; seed: number; q: number; realQ: number; cgl: bigint; vgl: bigint; sigZp: number; sigSeed: number; ben: number; benSeed: number };
const build = (s: Shape) => {
  const prepared: UserOperationV07 = {
    sender: "0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a", nonce: nonceForLeaf(0n, s.q),
    callData: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: [RECIPIENT, 0n, toHex(bytes(s.len, s.zp, s.seed))] }),
    callGasLimit: s.cgl, verificationGasLimit: s.vgl, preVerificationGas: 60_000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, signature: dummySignature(s.q),
  };
  const ben = toHex(bytes(20, s.ben, s.benSeed)) as Address;
  return { prepared, ben, real: (vgl: bigint): UserOperationV07 => ({ ...prepared, verificationGasLimit: vgl, nonce: nonceForLeaf(0n, s.realQ), signature: toHex(bytes(WALLET_SIG_LEN, s.sigZp, s.sigSeed)) }) };
};

describe("R4-04 / R4-05: the gas bound against Alto 0.0.21 and the EIP-7623 floor", () => {
  it("after fitEip7623Floor the op's real bundle gas limit covers its floor for any signature, nonce and beneficiary, and altoUpper never undercounts Alto", () => {
    const stats = { runs: 0, raised: 0, refused: 0 };
    fc.assert(fc.property(shape, (s) => {
      stats.runs++;
      const { prepared, ben, real } = build(s);
      const fitted = fitEip7623Floor(prepared, MULT);
      if (fitted.verificationGasLimit > prepared.verificationGasLimit) stats.raised++;
      const f = bundleGasFigures(fitted, MULT);
      const sent = real(fitted.verificationGasLimit);
      const lim = altoGasLimit(sent, ben);
      expect(f.altoUpper >= lim).toBe(true);
      expect(f.altoLower <= lim).toBe(true);
      expect(f.floor7623 >= floor7623(handleOps(sent, ben))).toBe(true);
      expect(lim >= floor7623(handleOps(sent, ben))).toBe(true);
      if (bundlerTxGasBound(fitted, MULT) > MAX_GAS_PER_OP) stats.refused++;
    }), { numRuns: RUNS });
    expect(stats.raised).toBeGreaterThan(0);
  }, 600_000);

  it("bundlerTxGasBound refuses (> 7M) an unfitted op whose floor is above Alto's lowest limit, and agrees with altoUpper otherwise", () => {
    fc.assert(fc.property(shape, (s) => {
      const { prepared } = build(s);
      const f = bundleGasFigures(prepared, MULT);
      const b = bundlerTxGasBound(prepared, MULT);
      if (f.floor7623 > f.altoLower) expect(b > MAX_GAS_PER_OP).toBe(true);
      else expect(b).toBe(f.altoUpper);
    }), { numRuns: RUNS });
  });

  it("A-07 / I-3: zero-heavy calldata is no longer over-counted at 16 gas per byte", () => {
    const { prepared } = build({ len: 64_000, zp: 1000, seed: 1, q: 1, realQ: 1, cgl: 60_000n, vgl: 320_000n, sigZp: 0, sigSeed: 1, ben: 0, benSeed: 1 });
    const f = bundleGasFigures(prepared, MULT);
    expect(f.altoUpper - f.altoLower).toBeLessThan(((BigInt(WALLET_SIG_LEN) + 20n + 32n) * 12n * MULT) / 100n + 2n);
  });
});

async function deployed(extra: Parameters<typeof newWallet>[2] = {}) {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net, extra);
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("included");
  net.estimate = (async (o: UserOperationV07) => ({ callGasLimit: 60_000n, verificationGasLimit: 320_000n, preVerificationGas: 60_000n + BigInt((o.callData.length - 2) / 2) * 16n })) as typeof net.estimate;
  return { net, w, a, storage };
}
const EXECUTOR = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const coversFloor = (op: UserOperationV07) => altoGasLimit(op, EXECUTOR) >= floor7623(handleOps(op, EXECUTOR));

describe("R4-04 / R4-05 through WalletCore", () => {
  it("R4-04 PoC port: 40 KB of half-zero data is sent with a bundle gas limit that covers the EIP-7623 floor", async () => {
    const { net, w, a } = await deployed();
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 0n, data: toHex(Uint8Array.from({ length: 40_000 }, (_, i) => (i % 2 === 0 ? 0xab : 0))) });
    expect(r.status).toBe("included");
    const op = net.sent.at(-1)!;
    expect(coversFloor(op)).toBe(true);
    expect(altoGasLimit(op, EXECUTOR) <= MAX_GAS_PER_OP).toBe(true);
  }, 120_000);

  for (const [name, data] of [
    ["R4-05: 16 KB non-zero", "0x" + "ab".repeat(16_000)],
    ["R4-05: 100 KB non-zero", "0x" + "ab".repeat(100_000)],
    ["R4-04: 64 KB all-zero", "0x" + "00".repeat(64_000)],
    ["R4-04: 100 KB all-zero", "0x" + "00".repeat(100_000)],
  ] as const) {
    it(name + " is sent and its bundle gas limit covers the floor and stays within 7M", async () => {
      const { net, w, a } = await deployed();
      expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 0n, data: data as Hex })).status).toBe("included");
      const op = net.sent.at(-1)!;
      expect(coversFloor(op)).toBe(true);
      expect(altoGasLimit(op, EXECUTOR) <= MAX_GAS_PER_OP).toBe(true);
    }, 120_000);
  }

  it("estimate() quotes the raised verificationGasLimit that send uses", async () => {
    const { net, w, a } = await deployed();
    const req = { accountId: a.id, to: RECIPIENT, valueWei: 0n, data: ("0x" + "ab".repeat(30_000)) as Hex };
    const q = await w.estimate(req);
    await w.buildAndSend(req);
    expect(q.verificationGasLimit).toBe(net.sent.at(-1)!.verificationGasLimit);
    expect(q.verificationGasLimit > 320_000n).toBe(true);
  }, 120_000);

  it("bundlerGasLimits: a lower bundler limit refuses with GAS_LIMIT before signing; invalid values are refused", async () => {
    const { net, a, storage } = await deployed();
    const w = newWallet(storage, net, { bundlerGasLimits: { maxGasPerOp: 1_000_000n } });
    await w.unlock(PASS);
    const before = net.sent.length, next = (await w.getLeafStatus(a.id)).used;
    await expect(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 0n, data: ("0x" + "ab".repeat(30_000)) as Hex })).rejects.toMatchObject({ code: "GAS_LIMIT" });
    expect(net.sent.length).toBe(before);
    expect((await w.getLeafStatus(a.id)).used).toBe(next);
    expect(() => newWallet(new MemoryStorage(), net, { bundlerGasLimits: { executorGasMultiplier: 99n } })).toThrow(/bundlerGasLimits/);
    expect(() => newWallet(new MemoryStorage(), net, { bundlerGasLimits: { maxGasPerOp: 0n } })).toThrow(/bundlerGasLimits/);
  }, 120_000);
});
