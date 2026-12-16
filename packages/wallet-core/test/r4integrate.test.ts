import { describe, expect, it } from "vitest";
import { encodeFunctionData, getAddress, hexToBytes, toHex, type Address, type Hex } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { ACCOUNT_ABI, nonceForLeaf, userOpHash, type UserOperationV07 } from "../src/userop.ts";
import { WALLET_LMS, WALLET_LMOTS, buildTree, lmsSignAt } from "../src/lms.ts";
import { NORMAL_LEAVES } from "../src/constants.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

const FOREIGN = { I: ("0x" + "11".repeat(16)) as Hex, root: ("0x" + "22".repeat(32)) as Hex };
const proposeData = (k: { I: Hex; root: Hex }) => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "proposeKeyRotation", args: [k.I, k.root] });
const cancelData = () => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "cancelKeyRotation" });
const leafOf = (op: UserOperationV07) => Number((op.nonce >> 64n) & 0xffffffffn);
const activeKey = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active");

async function setup() {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { dailyLimitWei: 10n ** 17n });
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  await w.planRotation(a.id);
  const k = activeKey(w, a.id);
  const key = { I: k.I as Hex, seed: new Uint8Array(k.seed) };
  return { net, storage, a, key, acct: net.accounts.get(getAddress(a.address) as Address)! };
}

async function thief(net: FakeNet, key: { I: Hex; seed: Uint8Array; tree?: any }, a: any, q: number, callData: Hex, callGasLimit = 60_000n) {
  const I = hexToBytes(key.I);
  const op: UserOperationV07 = {
    sender: a.address, nonce: nonceForLeaf(0n, q), callData, signature: "0x",
    callGasLimit, verificationGasLimit: 320_000n, preVerificationGas: 60_000n, maxFeePerGas: net.maxFee, maxPriorityFeePerGas: net.maxFee,
  };
  key.tree ??= buildTree(I, key.seed, WALLET_LMS, WALLET_LMOTS);
  op.signature = toHex(lmsSignAt(I, key.seed, key.tree, q, hexToBytes(userOpHash(op, 19480)), WALLET_LMS, WALLET_LMOTS, 4));
  (net as any).__thief = true;
  try { return await net.send(op); } finally { (net as any).__thief = false; }
}

/** A foreign rotation is pending and the owner's cancels start at a cancel-only leaf (D-01 setup). */
async function pendingTakeover() {
  const s = await setup();
  await thief(s.net, s.key, s.a, NORMAL_LEAVES, proposeData(FOREIGN));
  await thief(s.net, s.key, s.a, 1023, cancelData());
  await thief(s.net, s.key, s.a, NORMAL_LEAVES + 1, proposeData(FOREIGN));
  const w = newWallet(s.storage, s.net);
  await w.unlock(PASS);
  return { ...s, w };
}

describe("R4-01 x R4-07: resends of stored rotation ops share the persisted pending ledger", () => {
  it("repeated pending resends of one cancel hold exactly one ledger entry, released once it lands", async () => {
    const { net, a, w, acct } = await pendingTakeover();
    const realSend = net.send.bind(net);
    net.send = async () => { throw new TypeError("fetch failed"); };
    const first = await w.cancelRotation(a.id);
    expect(first.status).toBe("pending");
    const held = await w.pendingSends(a.id);
    expect(held.map((p) => p.userOpHash)).toEqual([first.userOpHash]);
    for (let i = 0; i < 3; i++) expect(await w.cancelRotation(a.id)).toMatchObject({ status: "pending", rebroadcast: true, userOpHash: first.userOpHash });
    expect(await w.pendingSends(a.id)).toEqual(held);
    net.send = realSend;
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included", rebroadcast: true, userOpHash: first.userOpHash });
    expect(await w.pendingSends(a.id)).toEqual([]);
    expect(acct.pending).toBeNull();
    expect(net.reuse).toEqual([]);
  }, 120_000);

  it("a resend's prefund check does not count its own pending charge a second time", async () => {
    const { net, a, w, acct } = await pendingTakeover();
    const realSend = net.send.bind(net);
    net.send = async () => { throw new TypeError("fetch failed"); };
    const first = await w.cancelRotation(a.id);
    const [p] = await w.pendingSends(a.id);
    expect(p.prefundWei > 0n).toBe(true);
    net.accountFunds = async () => ({ balance: p.prefundWei + p.prefundWei / 2n, deposit: 0n });
    net.send = realSend;
    expect(await w.cancelRotation(a.id)).toMatchObject({ status: "included", rebroadcast: true, userOpHash: first.userOpHash });
    expect(acct.pending).toBeNull();
  }, 120_000);

  it("a definitely rejected resend keeps the entry of the earlier submission it did not create; the new cancel is charged separately", async () => {
    const { net, a, w } = await pendingTakeover();
    const realSend = net.send.bind(net);
    net.send = async () => { throw new TypeError("fetch failed"); };
    const first = await w.cancelRotation(a.id);
    const leaves: number[] = [];
    net.send = async (op) => {
      leaves.push(leafOf(op));
      if (userOpHash({ ...op, signature: "0x" }, 19480).toLowerCase() === first.userOpHash) throw new Error("bundler rejected the UserOp: AA25 invalid account nonce");
      throw new TypeError("fetch failed");
    };
    const second = await w.cancelRotation(a.id);
    expect(second.status).toBe("pending");
    expect(second.rebroadcast).toBeUndefined();
    expect(second.leaf).not.toBe(first.leaf);
    expect(second.warning).toMatch(/refused to resend/);
    expect((await w.pendingSends(a.id)).map((x) => x.userOpHash).sort()).toEqual([first.userOpHash, second.userOpHash].sort());
    net.send = realSend;
  }, 120_000);
});

describe("R4-01 x R4-03: a stored op whose leaf was taken by another userOpHash is reported", () => {
  it("drops the stored cancel and warns that someone else signed on its leaf", async () => {
    const { net, a, w, key } = await pendingTakeover();
    net.send = async () => { throw new TypeError("fetch failed"); };
    const first = await w.cancelRotation(a.id);
    net.send = FakeNet.prototype.send.bind(net);
    await thief(net, key, a, first.leaf, cancelData(), 61_000n);   // same leaf, different userOpHash
    await thief(net, key, a, NORMAL_LEAVES + 2, proposeData(FOREIGN));
    const used = (await net.leafUsage(a.address, 0n, [first.leaf]))[0];
    expect(used).toBe(true);
    const r = await w.cancelRotation(a.id);
    expect(r.status).toBe("included");
    expect(r.leaf).not.toBe(first.leaf);
    expect(r.warning).toMatch(/leaf \d+ of an earlier signed cancel was used on chain by a UserOp this wallet did not sign/);
  }, 120_000);
});
