// A bundler update refusal, or an underpriced preVerificationGas refusal, must not sign a rotation on a fresh leaf.
import { describe, expect, it } from "vitest";
import { getAddress, type Address, type Hex } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { BundlerRejection } from "../src/errors.ts";
import { USEROP_GAS } from "../src/useropGas.ts";
import { VERIFICATION_GAS_WITH_DEPLOY } from "../src/constants.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

const FOREIGN = { I: ("0x" + "11".repeat(16)) as Hex, root: ("0x" + "22".repeat(32)) as Hex };
const UPDATE = "Update to PQ Wallet v1.2.1 before sending this rotation.";
const UNDERPRICED = "preVerificationGas is not enough, required: 82685, got: 70000";

async function ready() {
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  await w.planRotation(a.id);
  await w.exportBackup(PASS2);
  const root = (w as any).s.data.accounts[0].keys.find((k: any) => k.status === "active").root.slice(2);
  const acct = net.accounts.get(getAddress(a.address) as Address)!;
  return { net, w, a, root, acct };
}

const signedCount = async (w: any, root: string) => Object.keys(((await w.s.leaves.load(root)).state?.signed) ?? {}).length;

function rejectRotation(net: FakeNet, message: string) {
  const leaves: number[] = [];
  const real = net.send.bind(net);
  net.send = async (op) => {
    const data = op.callData.toLowerCase();
    if (data.startsWith("0x15aaf972") || data.startsWith("0x44100591")) {
      leaves.push(Number((op.nonce >> 64n) & 0xffffffffn));
      throw new BundlerRejection(message, -32602);
    }
    return real(op);
  };
  return leaves;
}

describe("rotation update refusal", () => {
  for (const [name, message] of [["update error", UPDATE], ["underpriced preVerificationGas", UNDERPRICED]] as const) {
    it("propose rejected with " + name + " does not sign a fresh leaf on retry", async () => {
      const { net, w, a, root } = await ready();
      const leaves = rejectRotation(net, message);
      const before = await signedCount(w, root);
      await expect(w.executeRotation(a.id)).rejects.toMatchObject({ code: "BUNDLER", message: expect.stringMatching(/Update PQ Wallet to v1\.2\.1/) });
      expect(leaves).toHaveLength(1);
      await expect(w.executeRotation(a.id)).rejects.toMatchObject({ message: expect.stringMatching(/Update PQ Wallet to v1\.2\.1/) });
      expect(leaves).toEqual([leaves[0], leaves[0]]);
      expect(await signedCount(w, root)).toBe(before + 1);
    });

    it("cancel rejected with " + name + " does not sign a fresh leaf on retry", async () => {
      const { net, w, a, root, acct } = await ready();
      acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
      const leaves = rejectRotation(net, message);
      const before = await signedCount(w, root);
      await expect(w.cancelRotation(a.id)).rejects.toMatchObject({ code: "BUNDLER", message: expect.stringMatching(/Update PQ Wallet to v1\.2\.1/) });
      expect(leaves).toHaveLength(1);
      await expect(w.cancelRotation(a.id)).rejects.toMatchObject({ message: expect.stringMatching(/Update PQ Wallet to v1\.2\.1/) });
      expect(new Set(leaves).size).toBe(1);
      expect(await signedCount(w, root)).toBe(before + 1);
    });
  }

  it("a stored rotation op resent unchanged shows the update refusal and signs no new leaf", async () => {
    const { net, w, a, root } = await ready();
    const leaves = rejectRotation(net, UPDATE);
    await expect(w.executeRotation(a.id)).rejects.toMatchObject({ message: expect.stringMatching(/Update PQ Wallet to v1\.2\.1/) });
    const storedLeaf = leaves[0];
    const before = await signedCount(w, root);
    await expect(w.executeRotation(a.id)).rejects.toMatchObject({ message: expect.stringMatching(/Update PQ Wallet to v1\.2\.1/) });
    expect(leaves.every((q) => q === storedLeaf)).toBe(true);
    expect(await signedCount(w, root)).toBe(before);
    await expect(w.executeRotation(a.id, { allowNewLeaf: true })).rejects.toMatchObject({ message: expect.stringMatching(/Update PQ Wallet to v1\.2\.1/) });
    expect(await signedCount(w, root)).toBe(before + 1);
  });
});

describe("deploy gas floors", () => {
  it("a tiny deploy estimate stays at or above the shared call and preVerification minimums", async () => {
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    net.estimate = async () => ({ callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n });
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    const op = net.sent.at(-1)!;
    expect(op.verificationGasLimit).toBeGreaterThanOrEqual(VERIFICATION_GAS_WITH_DEPLOY);
    expect(op.callGasLimit).toBeGreaterThanOrEqual(BigInt(USEROP_GAS.minimums.callGas));
    expect(op.preVerificationGas).toBeGreaterThanOrEqual(BigInt(USEROP_GAS.minimums.preVerificationGas));
  });
});
