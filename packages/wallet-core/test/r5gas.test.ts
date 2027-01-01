import { describe, expect, it } from "vitest";
import { encodeFunctionData, getAddress, hexToBytes, toHex, type Address, type Hex } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { ACCOUNT_ABI, DEFAULT_BUNDLER_GAS_LIMITS, bundleGasFigures, fitEip7623Floor, nonceForLeaf, userOpHash, type UserOperationV07 } from "../src/userop.ts";
import { WALLET_LMS, WALLET_LMOTS, buildTree, lmsSignAt } from "../src/lms.ts";
import {
  CANCEL_ONLY_LEAVES_START, CHAIN_HAS_EIP7623, DEFAULT_MAX_ROTATION_GAS_COST_WEI, NORMAL_LEAVES, ROTATE_URGENT_AT, WARN_AT,
} from "../src/constants.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";
// R5 review: proposals walk free propose leaves in a per-install order, like cancels.
const expectProposeLeaf = (q: number) => { expect(q).toBeGreaterThanOrEqual(NORMAL_LEAVES); expect(q).toBeLessThan(CANCEL_ONLY_LEAVES_START); };

const GWEI = 1_000_000_000n;
const FLOOR_CAP = 10n ** 15n; // 0.001 QMS, the lowest gasCostCapGwei PQAccountV2 allows
const ROT_CAP = 5n * 10n ** 16n; // 0.05 QMS, PQAccountV2.3 ROTATION_GAS_COST_CAP_GWEI
// FakeNet estimates 400k / 50k / 60k. The wallet adds 20% and clamps preVerificationGas to the 90k minimum.
const SIGNED_GAS = 630_000n;
const SIGNED_CANCEL_GAS = 630_005n;
// getGasCaps reports the shared fallback defaults, which is what a rotation op uses when estimation fails.
const CANCEL_GAS = 100_000n + 21_000n + 90_005n, PROPOSE_GAS = 480_000n + 21_000n + 90_000n;
const FOREIGN = { I: ("0x" + "11".repeat(16)) as Hex, root: ("0x" + "22".repeat(32)) as Hex };
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };
const proposeData = (k = FOREIGN) => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "proposeKeyRotation", args: [k.I, k.root] });
const cancelData = () => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "cancelKeyRotation" });
const rootOf = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active").root.slice(2);
const nextOf = async (w: any, root: string) => (await w.s.leaves.load(root)).state.next as number;

async function setup(used?: number, extra: Parameters<typeof newWallet>[2] = {}) {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net, extra);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { dailyLimitWei: 10n ** 17n });
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  await w.planRotation(a.id);
  await w.exportBackup(PASS2);
  const root = rootOf(w, a.id);
  if (used !== undefined) await (w as any).s.leaves.fastForward(root, 0, used);
  return { net, storage, w, a, root, acct: net.accounts.get(getAddress(a.address) as Address)! };
}

/** Someone else holding a copy of the current key signs leaf q. */
async function thief(net: FakeNet, w: any, a: any, q: number, callData: Hex) {
  const k = w.s.data.accounts.find((x: any) => x.id === a.id).keys.find((x: any) => x.status === "active");
  const I = hexToBytes(k.I as Hex);
  const op: UserOperationV07 = {
    sender: a.address, nonce: nonceForLeaf(0n, q), callData, signature: "0x",
    callGasLimit: 60_000n, verificationGasLimit: 320_000n, preVerificationGas: 60_000n,
    maxFeePerGas: GWEI, maxPriorityFeePerGas: GWEI,
  };
  const hash = userOpHash(op, 19480);
  op.signature = toHex(lmsSignAt(I, k.seed, buildTree(I, k.seed, WALLET_LMS, WALLET_LMOTS), q, hexToBytes(hash), WALLET_LMS, WALLET_LMOTS, 4));
  return net.send(op);
}

describe("R5 gas: rotation-safety ops have their own, higher cap", () => {
  it("V2.3 account lowered to the 0.001 QMS floor: an ordinary send at 3 gwei is refused, a propose at 80 gwei and a cancel at 100 gwei go through", async () => {
    const { net, w, a, acct, root } = await setup(6);
    acct.gasCapWei = FLOOR_CAP;
    acct.rotationFloorWei = ROT_CAP;
    net.maxFee = 3n * GWEI;
    const before = net.sent.length;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("GAS_CAP");
    expect(net.sent.length).toBe(before);
    expect(await nextOf(w, root)).toBe(6);
    net.maxFee = 70n * GWEI;
    const p = await w.executeRotation(a.id);
    expect(p.phase).toBe("proposed");
    expectProposeLeaf(p.send!.leaf);
    net.maxFee = 70n * GWEI;
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included", leaf: 6 });
    expect(acct.pending).toBeNull();
    expect(net.reuse).toEqual([]);
  });

  it("above the rotation cap: CANCEL_GAS_CAPPED and ROTATION_GAS_CAPPED, nothing signed", async () => {
    const { net, w, a, acct, root } = await setup(6);
    acct.gasCapWei = FLOOR_CAP;
    acct.rotationFloorWei = ROT_CAP;
    net.maxFee = 80n * GWEI; // 630k x 80 gwei = 0.0504 QMS, above the 0.05 QMS rotation cap
    const before = net.sent.length;
    expect(await code(w.executeRotation(a.id))).toBe("ROTATION_GAS_CAPPED");
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    expect(await code(w.cancelRotation(a.id))).toBe("CANCEL_GAS_CAPPED");
    expect(net.sent.length).toBe(before);
    expect(await nextOf(w, root)).toBe(6);
    net.maxFee = 70n * GWEI; // 630k x 70 gwei = 0.0441 QMS fits
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included", leaf: 6 });
  });

  it("V2.2 account (no on-chain rotation cap): rotation ops stay held to the account's cap and the error says why", async () => {
    const net = new FakeNet(), storage = new MemoryStorage();
    const w = newWallet(storage, net);
    await w.createVault(PASS);
    const a = await w.createAccount("Main", { factoryVersion: "2.2", dailyLimitWei: 10n ** 17n });
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    const root = rootOf(w, a.id);
    await (w as any).s.leaves.fastForward(root, 0, 6);
    const acct = net.accounts.get(getAddress(a.address) as Address)!;
    acct.gasCapWei = FLOOR_CAP;
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    net.maxFee = 2n * GWEI;
    const e = await w.cancelRotation(a.id).catch((x) => x);
    expect(e.code).toBe("CANCEL_GAS_CAPPED");
    expect(e.message).toMatch(/V2\.2/);
    net.maxFee = 1n * GWEI;
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included" });
  });

  it("the wallet's own maxRotationGasCostWei is respected when lower than the account's", async () => {
    const { net, w, a, acct } = await setup(6, { maxRotationGasCostWei: 10n ** 16n });
    acct.rotationFloorWei = ROT_CAP;
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    net.maxFee = 30n * GWEI; // 630k x 30 gwei is above the wallet's 0.01 QMS cap
    expect(await code(w.cancelRotation(a.id))).toBe("CANCEL_GAS_CAPPED");
    net.maxFee = 15n * GWEI; // 630k x 15 gwei fits
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included" });
  });

  it("getGasCaps shows the normal and the rotation cap and the highest fee a cancel or propose fits", async () => {
    const { w, a, acct } = await setup(6);
    acct.gasCapWei = FLOOR_CAP;
    acct.rotationFloorWei = ROT_CAP;
    const c = await w.getGasCaps(a.id);
    expect(c).toMatchObject({ normalCapWei: FLOOR_CAP, rotationCapWei: ROT_CAP, onChainRotationCap: true, cancelGas: CANCEL_GAS, proposeGas: PROPOSE_GAS });
    expect(c.cancelMaxFeePerGas).toBe(ROT_CAP / CANCEL_GAS);
    expect(c.cancelMaxFeePerGas > 70n * GWEI).toBe(true);
    expect(c.proposeMaxFeePerGas > 70n * GWEI).toBe(true);
    delete acct.rotationFloorWei;
    expect(await w.getGasCaps(a.id)).toMatchObject({ normalCapWei: FLOOR_CAP, rotationCapWei: FLOOR_CAP, onChainRotationCap: false });
    expect(DEFAULT_MAX_ROTATION_GAS_COST_WEI).toBe(ROT_CAP);
  });

  it("the prefund check still guards a rotation-cap cancel: refused before signing when the account cannot prefund it", async () => {
    const { net, w, a, acct, root } = await setup(6);
    acct.gasCapWei = FLOOR_CAP;
    acct.rotationFloorWei = ROT_CAP;
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    net.maxFee = 70n * GWEI;
    const need = SIGNED_CANCEL_GAS * net.maxFee;
    let funds = { balance: 0n, deposit: need - 1n };
    (net as any).accountFunds = async () => funds;
    const before = net.sent.length;
    const e = await w.cancelRotation(a.id).catch((x) => x);
    expect(e.code).toBe("INSUFFICIENT_FUNDS");
    expect(e.message).toMatch(/insufficient funds/);
    expect(net.sent.length).toBe(before);
    expect(await nextOf(w, root)).toBe(6);
    funds = { balance: 0n, deposit: need };
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included", leaf: 6 });
  });

  it("estimate() keeps the normal cap and still reports the prefund check", async () => {
    const { net, w, a, acct } = await setup(6);
    acct.gasCapWei = FLOOR_CAP;
    acct.rotationFloorWei = ROT_CAP;
    net.maxFee = GWEI;
    const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(q.maxCostWei <= FLOOR_CAP).toBe(true);
    expect(q.prefund.ok).toBe(true);
    net.maxFee = 3n * GWEI;
    expect(await code(w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("GAS_CAP");
  });
});

describe("R5 EIP-7623 (active on QMS Testnet 2)", () => {
  it("is recorded as active, and the fixed cancel and propose limits already cover the bundle's calldata floor", async () => {
    expect(CHAIN_HAS_EIP7623).toBe(true);
    const { net, w, a } = await setup(6);
    await w.executeRotation(a.id);
    await w.cancelRotation(a.id);
    const [prop, canc] = net.sent.slice(-2);
    for (const op of [prop, canc]) {
      const f = bundleGasFigures(op, DEFAULT_BUNDLER_GAS_LIMITS.executorGasMultiplier);
      expect(f.floor7623 <= f.altoLower).toBe(true);
      expect(fitEip7623Floor(op, DEFAULT_BUNDLER_GAS_LIMITS.executorGasMultiplier).verificationGasLimit).toBe(op.verificationGasLimit);
    }
    expect(canc.verificationGasLimit + canc.callGasLimit + canc.preVerificationGas).toBe(SIGNED_CANCEL_GAS);
    expect(prop.verificationGasLimit + prop.callGasLimit + prop.preVerificationGas).toBe(SIGNED_GAS);
  });
});

describe("R5 B-08: the owner can always propose while a propose leaf is free on chain", () => {
  it("own propose, own cancel, propose again: the cancel takes a cancel-only leaf, the 2nd proposal another propose leaf", async () => {
    const { net, w, a, acct } = await setup(NORMAL_LEAVES);
    const p0 = (await w.executeRotation(a.id)).send!.leaf;
    expectProposeLeaf(p0);
    { const c0 = await w.cancelRotation(a.id); expect(c0.status).toBe("included"); expect(c0.leaf).toBeGreaterThanOrEqual(CANCEL_ONLY_LEAVES_START); } // R5-1: per-install cancel-only order
    const p = await w.executeRotation(a.id);
    expect(p.phase).toBe("proposed");
    expectProposeLeaf(p.send!.leaf);
    expect(p.send!.leaf).not.toBe(p0);
    expect(acct.pending).not.toBeNull();
    expect(net.reuse).toEqual([]);
  });

  it("a thief who spends propose leaf 1015 cannot stop the owner from proposing", async () => {
    const { net, w, a, acct } = await setup(30);
    await thief(net, w, a, CANCEL_ONLY_LEAVES_START - 1, proposeData());
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included", leaf: 30 });
    expect(acct.pending).toBeNull();
    const p = await w.executeRotation(a.id);
    expect(p.phase).toBe("proposed");
    expectProposeLeaf(p.send!.leaf);
    expect(p.send!.leaf).not.toBe(CANCEL_ONLY_LEAVES_START - 1);
    expect(net.reuse).toEqual([]);
  });

  it("used propose and cancel leaves never push the ordinary counter: after a relaunch the owner still sends on leaf 500", async () => {
    const { net, storage, w, a, root } = await setup(500);
    await thief(net, w, a, NORMAL_LEAVES, proposeData());
    await thief(net, w, a, CANCEL_ONLY_LEAVES_START, cancelData());
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    // R5-1: the thief's leaves pause ordinary sends until the owner acknowledges them; the counter is untouched.
    expect(await code(w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("FOREIGN_SIGNER");
    expect(await nextOf(w2, root)).toBe(500);
    expect((await w2.getForeignLeafAlert(a.id)).flagged).toEqual([NORMAL_LEAVES, CANCEL_ONLY_LEAVES_START]);
    expect(await w2.acknowledgeForeignLeaves(a.id)).toBe(2);
    expect(await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).toMatchObject({ status: "included", leaf: 500 });
    expect(await nextOf(w2, root)).toBe(501);
    const p = await w2.executeRotation(a.id);
    expectProposeLeaf(p.send!.leaf);
    expect(p.send!.leaf).not.toBe(NORMAL_LEAVES);
    expect(await nextOf(w2, root)).toBe(501);
  });

  it("a propose leaf this wallet already bound to a message is never signed again, and binding one does not move the counter", async () => {
    const { net, w, a, root } = await setup(5);
    await (w as any).s.leaves.fastForward(root, 0, 0, { [NORMAL_LEAVES]: "ab".repeat(32) });
    expect(await nextOf(w, root)).toBe(5);
    const p = await w.executeRotation(a.id);
    expectProposeLeaf(p.send!.leaf);
    expect(p.send!.leaf).not.toBe(NORMAL_LEAVES);
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included", leaf: 5 });
    const p2 = await w.executeRotation(a.id);
    expectProposeLeaf(p2.send!.leaf);
    expect([NORMAL_LEAVES, p.send!.leaf]).not.toContain(p2.send!.leaf);
    expect(await nextOf(w, root)).toBe(6);
    expect(net.reuse).toEqual([]);
  });

  it("a relaunch keeps propose-leaf bindings above the counter (the stored state stays valid)", async () => {
    const { net, storage, w, a, root } = await setup(5);
    const q = (await w.executeRotation(a.id)).send!.leaf;
    expectProposeLeaf(q);
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    const l = await (w2 as any).s.leaves.load(root);
    expect(l.status).toBe("ok");
    expect(l.state.next).toBe(5);
    expect(l.state.signed[q]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("warns from leaf 900 and says ROTATE NOW from leaf 960", async () => {
    const { w, a } = await setup(WARN_AT);
    expect(await w.getLeafStatus(a.id)).toMatchObject({ warn: true, urgent: false });
    const r1 = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(r1.warning).toMatch(/Rotate soon/);
    await (w as any).s.leaves.fastForward(rootOf(w, a.id), 0, ROTATE_URGENT_AT);
    expect(await w.getLeafStatus(a.id)).toMatchObject({ warn: true, urgent: true });
    const r2 = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(r2.warning).toMatch(/ROTATE NOW: only 47 ordinary sends left/);
    const plan = await w.planRotation(a.id);
    expect(plan).toMatchObject({ urgent: true, recommended: true });
    expect(plan.summary).toMatch(/ROTATE NOW/);
  });
});
