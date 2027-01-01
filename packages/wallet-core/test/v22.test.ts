import { describe, expect, it } from "vitest";
import { encodeFunctionData, getAddress, hexToBytes, toHex, type Address, type Hex } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { ACCOUNT_ABI, nonceForLeaf, userOpHash, type UserOperationV07 } from "../src/userop.ts";
import { WALLET_LMS, WALLET_LMOTS, buildTree, lmsSignAt } from "../src/lms.ts";
import { CANCEL_ONLY_LEAVES, CANCEL_ONLY_LEAVES_START, NORMAL_LEAVES, PROPOSE_LEAVES } from "../src/constants.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";
// R5 review: proposals walk free propose leaves in a per-install order, like cancels.
const expectProposeLeaf = (q: number) => { expect(q).toBeGreaterThanOrEqual(NORMAL_LEAVES); expect(q).toBeLessThan(CANCEL_ONLY_LEAVES_START); };

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };
const FOREIGN = { I: ("0x" + "11".repeat(16)) as Hex, root: ("0x" + "22".repeat(32)) as Hex };
const proposeData = (k = FOREIGN) => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "proposeKeyRotation", args: [k.I, k.root] });
const cancelData = () => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "cancelKeyRotation" });

async function setup(used?: number) {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { factoryVersion: "2.2", dailyLimitWei: 10n ** 17n });
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  await w.planRotation(a.id);
  await w.exportBackup(PASS2);
  const root = rootOf(w, a.id);
  if (used !== undefined) await (w as any).s.leaves.fastForward(root, 0, used);
  return { net, storage, w, a, root, acct: net.accounts.get(getAddress(a.address) as Address)! };
}
const rootOf = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active").root.slice(2);
const nextOf = async (w: any, root: string) => (await w.s.leaves.load(root)).state.next as number;

/** Someone else holding a copy of the current key signs leaf q (unauthorized signer), from the key's I and seed alone. */
async function thief(net: FakeNet, w: any, a: any, q: number, callData: Hex, over: Partial<UserOperationV07> = {}) {
  const k = w.s.data.accounts.find((x: any) => x.id === a.id).keys.find((x: any) => x.status === "active");
  const I = hexToBytes(k.I as Hex);
  const base = net.sent[0];
  const op: UserOperationV07 = {
    sender: a.address, nonce: nonceForLeaf(0n, q), callData, signature: "0x",
    callGasLimit: 100_000n, verificationGasLimit: 400_000n, preVerificationGas: 60_000n,
    maxFeePerGas: base.maxFeePerGas, maxPriorityFeePerGas: base.maxPriorityFeePerGas, ...over,
  };
  const hash = userOpHash(op, 19480);
  const tree = buildTree(I, k.seed, WALLET_LMS, WALLET_LMOTS);
  op.signature = toHex(lmsSignAt(I, k.seed, tree, q, hexToBytes(hash), WALLET_LMS, WALLET_LMOTS, 4));
  return net.send(op);
}
const used = async (net: FakeNet, a: any, q: number) => (await net.leafUsage(a.address, 0n, [q]))[0];

describe("PQAccountV2.2 leaf classes and allocation", () => {
  it("exports the contract's leaf class constants", () => {
    expect([NORMAL_LEAVES, PROPOSE_LEAVES, CANCEL_ONLY_LEAVES_START, CANCEL_ONLY_LEAVES]).toEqual([1008, 8, 1016, 8]);
  });

  it("proposes with whole proposeKeyRotation callData on leaf 1008 and verificationGasLimit >= 400k; normal sends never use 1008+", async () => {
    const { net, w, a, root } = await setup(3);
    const r = await w.executeRotation(a.id);
    expect(r.phase).toBe("proposed");
    expectProposeLeaf(r.send!.leaf);
    const op = net.sent.at(-1)!;
    expect(op.callData.slice(0, 10)).toBe(proposeData().slice(0, 10));
    expect((op.callData.length - 2) / 2).toBe(68);
    expect(op.verificationGasLimit >= 400_000n).toBe(true);
    // B-08: a propose leaf is claimed by its binding; the ordinary counter stays, so sends go on during the delay.
    expect(await nextOf(w, root)).toBe(3);
    expect(await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).toMatchObject({ status: "included", leaf: 3 });
    expect(net.events.map((e) => e.name)).toEqual(["KeyRotationRecorded", "KeyRotationProposed"]);
  });

  it("a normal send whose counter reached 1008 is refused without signing", async () => {
    const { net, w, a } = await setup(NORMAL_LEAVES);
    const before = net.sent.length;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("KEYS_EXHAUSTED");
    expect(net.sent.length).toBe(before);
  });

  it("cancel uses the next leaf where the counter is (normal leaf while any remain), never skipping to 1016", async () => {
    const { net, w, a, acct } = await setup(20);
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    const c = await w.cancelRotation(a.id);
    expect(c).toMatchObject({ status: "included", leaf: 20 });
    expect(net.sent.at(-1)!.callData).toBe(cancelData());
    expect(acct.pending).toBeNull();
  });

  it("B-08: with no ordinary leaves left a cancel takes a cancel-only leaf, never a propose leaf; proposing then uses a free propose leaf", async () => {
    const { net, w, a, acct } = await setup(NORMAL_LEAVES + 2);
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    { const c0 = await w.cancelRotation(a.id); expect(c0.status).toBe("included"); expect(c0.leaf).toBeGreaterThanOrEqual(CANCEL_ONLY_LEAVES_START); } // R5-1: per-install cancel-only order
    for (let q = NORMAL_LEAVES; q < CANCEL_ONLY_LEAVES_START; q++) expect(await used(net, a, q)).toBe(false);
    const p = await w.executeRotation(a.id);
    expect(p.phase).toBe("proposed");
    expect(p.send!.leaf).toBeGreaterThanOrEqual(NORMAL_LEAVES);
    expect(p.send!.leaf).toBeLessThan(CANCEL_ONLY_LEAVES_START);
    expect(net.reuse).toEqual([]);
  });

  it("B-08: proposing is refused without signing only once all 8 propose leaves are used on chain", async () => {
    const { net, w, a } = await setup(5);
    for (let q = NORMAL_LEAVES; q < CANCEL_ONLY_LEAVES_START; q++) net.markUsed(a.address, 0n, q);
    const before = net.sent.length;
    expect(await code(w.executeRotation(a.id))).toBe("KEYS_EXHAUSTED");
    expect(net.sent.length).toBe(before);
    expect(await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).toMatchObject({ status: "included", leaf: 5 });
  });

  it("B-08: a counter past 1016 (resync or restore) can still propose on a free propose leaf, and cancels use cancel-only leaves", async () => {
    const { net, w, a, acct } = await setup(CANCEL_ONLY_LEAVES_START + 1);
    const p = await w.executeRotation(a.id);
    expect(p.phase).toBe("proposed");
    expect(p.send!.leaf).toBeGreaterThanOrEqual(NORMAL_LEAVES);
    expect(p.send!.leaf).toBeLessThan(CANCEL_ONLY_LEAVES_START);
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    // R5-1: each install walks the free cancel-only leaves in its own fixed order; 1016 (skipped, never signed) is one of them.
    const c1 = await w.cancelRotation(a.id);
    expect(c1.status).toBe("included");
    expect(c1.leaf).toBeGreaterThanOrEqual(CANCEL_ONLY_LEAVES_START);
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    const c2 = await w.cancelRotation(a.id);
    expect(c2.status).toBe("included");
    expect(c2.leaf).toBeGreaterThanOrEqual(CANCEL_ONLY_LEAVES_START);
    expect(c2.leaf).not.toBe(c1.leaf);
    expect(net.reuse).toEqual([]);
  });
});

describe("PQAccountV2.2 fakenet validation rules", () => {
  it("rejects would-be-noop key management and wrong leaf classes without spending a leaf", async () => {
    const { net, w, a, acct } = await setup(5);
    const reject = async (q: number, data: Hex) => { await expect(thief(net, w, a, q, data)).rejects.toThrow(/AA24/); expect(await used(net, a, q)).toBe(false); };
    await reject(NORMAL_LEAVES, cancelData());                       // cancel, nothing pending
    await reject(5, proposeData());                                  // propose on a normal leaf
    await reject(CANCEL_ONLY_LEAVES_START, proposeData());           // propose on a cancel-only leaf
    await reject(CANCEL_ONLY_LEAVES_START, net.sent[0].callData);     // normal op on a cancel-only leaf
    await reject(NORMAL_LEAVES + 1, net.sent[0].callData);           // normal op on a propose leaf
    await reject(NORMAL_LEAVES, proposeData({ I: ("0x" + "00".repeat(16)) as Hex, root: FOREIGN.root })); // unusable key
    await thief(net, w, a, NORMAL_LEAVES, proposeData());
    expect(acct.pending).toMatchObject({ root: FOREIGN.root });
    await reject(NORMAL_LEAVES + 1, proposeData());                  // propose while pending
    await reject(6, proposeData());
    expect(acct.pending).toMatchObject({ root: FOREIGN.root });
    expect(net.reuse).toEqual([]);
  });

  it("a dropped (never included) propose does not record anything", async () => {
    const { net, w, a, acct } = await setup(5);
    net.dropNext = 1;
    await thief(net, w, a, NORMAL_LEAVES, proposeData());
    expect(acct.pending).toBeNull();
    expect(await used(net, a, NORMAL_LEAVES)).toBe(false);
  });
});

describe("PQAccountV2.2 thief scenario", () => {
  it("after 8 foreign proposes and 7 cancels the owner still cancels the pending rotation (cancel-only leaf)", async () => {
    const { net, w, a, acct } = await setup(30);
    let c = 40;
    for (let i = 0; i < 8; i++) {
      await thief(net, w, a, NORMAL_LEAVES + i, proposeData());
      if (i < 7) await thief(net, w, a, c++, cancelData());
    }
    expect(acct.pending).toMatchObject({ root: FOREIGN.root });
    for (let q = NORMAL_LEAVES; q < CANCEL_ONLY_LEAVES_START; q++) expect(await used(net, a, q)).toBe(true);
    const st = await w.getPendingRotation(a.id);
    expect(st).toMatchObject({ pending: true, halfPending: false, isOurs: false, phase: "foreign-pending", root: FOREIGN.root });
    expect(await code(w.executeRotation(a.id))).toBe("ROTATION_PENDING_FOREIGN");
    // The owner's counter (30) is behind: the guard sees the thief's ordinary leaves (40..46) and resyncs. B-08: only
    // ordinary leaves move the counter, so the owner keeps its ordinary leaves and cancels on one of them.
    expect(await code(w.cancelRotation(a.id))).toBe("ROLLBACK_DETECTED");
    const r = await w.cancelRotation(a.id);
    expect(r.status).toBe("included");
    expect(r.leaf).toBeGreaterThan(46);
    expect(r.leaf).toBeLessThan(NORMAL_LEAVES);
    expect(acct.pending).toBeNull();
    expect(net.reuse).toEqual([]);
  });

  it("thief cancels on cancel-only leaves: one cancel-only leaf is still left, and the owner cancels on its next counter leaf (30)", async () => {
    const { net, w, a, acct } = await setup(30);
    for (let i = 0; i < 8; i++) {
      await thief(net, w, a, NORMAL_LEAVES + i, proposeData());
      if (i < 7) await thief(net, w, a, CANCEL_ONLY_LEAVES_START + i, cancelData());
    }
    expect(acct.pending).toMatchObject({ root: FOREIGN.root });
    // The owner counter (30) is behind, but nothing in the guard window 30..61 is used, so the cancel uses leaf 30.
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included", leaf: 30 });
    expect(await used(net, a, 1023)).toBe(false);
    expect(acct.pending).toBeNull();
    expect(net.reuse).toEqual([]);
  });

  it("thief cancels on cancel-only leaves and the owner has no normal leaves left: the owner lands on the last cancel-only leaf", async () => {
    const { net, w, a, acct } = await setup(NORMAL_LEAVES);
    for (let i = 0; i < 8; i++) {
      await thief(net, w, a, NORMAL_LEAVES + i, proposeData());
      if (i < 7) await thief(net, w, a, CANCEL_ONLY_LEAVES_START + i, cancelData());
    }
    expect(acct.pending).toMatchObject({ root: FOREIGN.root });
    // No ordinary leaves left: the cancel-only scan finds the one unused cancel-only leaf directly.
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included", leaf: 1023 });
    expect(acct.pending).toBeNull();
    expect(net.reuse).toEqual([]);
  });

  it("after unlock the resync moves past the thief's ordinary leaves only (B-08), and the owner cancels on an ordinary leaf", async () => {
    const { net, storage, w, a, acct } = await setup(30);
    let c = 40;
    for (let i = 0; i < 8; i++) {
      await thief(net, w, a, NORMAL_LEAVES + i, proposeData());
      if (i < 7) await thief(net, w, a, c++, cancelData());
    }
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    const r = await w2.cancelRotation(a.id);
    expect(r.status).toBe("included");
    expect(r.leaf).toBeGreaterThan(46);
    expect(r.leaf).toBeLessThan(NORMAL_LEAVES);
    expect(acct.pending).toBeNull();
  });
});

describe("PQAccountV2.2 half-pending and pending rotation reads", () => {
  it("reports half-pending when the proposal was recorded but its execution failed; cancel + repropose recovers", async () => {
    const { net, w, a, acct } = await setup(4);
    net.failNextProposeExecution = true;
    const r = await w.executeRotation(a.id);
    expect(r.phase).toBe("half-pending");
    expect(r.send!.status).toBe("reverted");
    expect(acct.pending).toMatchObject({ executeAfter: 0 });
    expect(await w.getPendingRotation(a.id)).toMatchObject({ pending: true, halfPending: true, executeAfter: 0, isOurs: true, phase: "half-pending" });
    expect((await w.planRotation(a.id)).phase).toBe("half-pending");
    expect((await w.getAccountStatus(a.id)).rotation.phase).toBe("half-pending");
    const again = await w.executeRotation(a.id);
    expect(again.phase).toBe("half-pending");
    expect(again.send).toBeUndefined();
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included" });
    expect(acct.pending).toBeNull();
    const p = await w.executeRotation(a.id);
    expect(p.phase).toBe("proposed");
    expect(p.executeAfter).toBe(net.now + 172800);
  });

  it("getPendingRotation flags a foreign proposal, including a foreign half-pending one, without writing", async () => {
    const { net, w, a, acct, root } = await setup(4);
    expect(await w.getPendingRotation(a.id)).toMatchObject({ pending: false, halfPending: false, isOurs: false, phase: "not-proposed", I: null, root: null });
    acct.pending = { ...FOREIGN, executeAfter: 0 };
    expect(await w.getPendingRotation(a.id)).toMatchObject({ pending: true, halfPending: true, isOurs: false, phase: "foreign-half-pending" });
    expect(await code(w.executeRotation(a.id))).toBe("ROTATION_PENDING_FOREIGN");
    acct.pending = { ...FOREIGN, executeAfter: net.now + 100 };
    expect(await w.getPendingRotation(a.id)).toMatchObject({ pending: true, halfPending: false, isOurs: false, phase: "foreign-pending", I: FOREIGN.I });
    expect(await nextOf(w, root)).toBe(4);
    await w.cancelRotation(a.id);
    await w.executeRotation(a.id);
    const own = await w.getPendingRotation(a.id);
    expect(own).toMatchObject({ pending: true, halfPending: false, isOurs: true, phase: "proposed" });
  });
});

describe("PQAccountV2.2 zero fee", () => {
  it("refuses zero-fee propose and cancel before signing", async () => {
    const { net, w, a, acct, root } = await setup(4);
    net.maxFee = 0n;
    expect(await code(w.executeRotation(a.id))).toBe("ZERO_FEE");
    acct.pending = { ...FOREIGN, executeAfter: net.now + 100 };
    expect(await code(w.cancelRotation(a.id))).toBe("ZERO_FEE");
    expect(await nextOf(w, root)).toBe(4);
    net.maxFee = 1_000_000_000n;
  });

  it("fakenet rejects a zero-fee propose or cancel even with a paymaster", async () => {
    const { net, w, a } = await setup(4);
    const pm = { paymasterAndData: ("0x" + "99".repeat(20)) as Hex, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
    await expect(thief(net, w, a, NORMAL_LEAVES, proposeData(), pm)).rejects.toThrow(/zero maxFeePerGas/);
    expect(await used(net, a, NORMAL_LEAVES)).toBe(false);
  });
});

describe("PQAccountV2.2 cancel under a low gas cost cap (N-02)", () => {
  const FLOOR = 10n ** 15n; // 0.001 QMS, the lowest gasCostCapGwei the contract allows
  async function capped(fee: bigint) {
    const t = await setup(6);
    t.acct.pending = { ...FOREIGN, executeAfter: t.net.now + 3600 };
    t.acct.gasCapWei = FLOOR;
    t.net.maxFee = fee;
    return t;
  }

  it("cancel uses the estimated limits and fits the 0.001 QMS floor cap at 1.5 gwei", async () => {
    const { net, w, a, acct, root } = await capped(1_500_000_000n);
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included", leaf: 6 });
    const op = net.sent.at(-1)!;
    expect([op.verificationGasLimit, op.callGasLimit, op.preVerificationGas]).toEqual([480_000n, 60_000n, 90_005n]);
    expect(acct.pending).toBeNull();
    expect(await nextOf(w, root)).toBe(7);
  });

  it("returns CANCEL_GAS_CAPPED without signing when even tight limits exceed the cap (3 gwei at the floor)", async () => {
    const { net, w, a, acct, root } = await capped(3_000_000_000n);
    const before = net.sent.length;
    expect(await code(w.cancelRotation(a.id))).toBe("CANCEL_GAS_CAPPED");
    expect(net.sent.length).toBe(before);
    expect(await nextOf(w, root)).toBe(6);
    expect(acct.pending).toMatchObject({ root: FOREIGN.root });
    net.maxFee = 1_000_000_000n;
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included", leaf: 6 });
  });

});

describe("PQAccountV2.2 finalize sent alone and checked (N-01)", () => {
  async function ready() {
    const t = await setup(5);
    const prop = await t.w.executeRotation(t.a.id);
    expect(prop.phase).toBe("proposed");
    t.net.now += 172800;
    return t;
  }

  it("a successful finalize is one UserOp and is confirmed against keyEpoch, lmsRoot and pendingKeyRotation", async () => {
    const { net, w, a, acct } = await ready();
    const before = net.sent.length;
    const plan = await w.planRotation(a.id);
    const fin = await w.executeRotation(a.id);
    expect(fin).toMatchObject({ phase: "finalized", newEpoch: 1 });
    expect(fin.send).toMatchObject({ status: "included", leaf: 0, epoch: 1 });
    expect(net.sent.length).toBe(before + 1);
    expect(acct).toMatchObject({ epoch: 1n, root: plan.newRoot, pending: null });
    expect(net.reuse).toEqual([]);
  });

  it("a finalize that is included but reverts returns finalize-failed and says a new-key leaf was used", async () => {
    const { net, w, a, acct } = await ready();
    const before = net.sent.length;
    net.failNextFinalizeExecution = true;
    const fin = await w.executeRotation(a.id);
    expect(fin.phase).toBe("finalize-failed");
    expect(fin.newKeyLeafUsed).toBe(true);
    expect(fin.send).toMatchObject({ status: "reverted", leaf: 0, epoch: 1 });
    expect(fin.message).toMatch(/leaf of the new key .* was used/);
    expect(fin.message).toMatch(/nothing is pending/);
    expect(net.sent.length).toBe(before + 1);
    expect(acct).toMatchObject({ epoch: 0n, pending: null });
  });
});
