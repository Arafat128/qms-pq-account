// R-09: a propose or a cancel must not be signed when the ceiling would cut the gas below the estimate or the fallback.
// A short op fails on chain and spends the one-time leaf.
import { describe, expect, it } from "vitest";
import { getAddress, type Address, type Hex } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { CoreError } from "../src/errors.ts";
import { USEROP_GAS, clampGas } from "../src/useropGas.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

const FOREIGN = { I: ("0x" + "11".repeat(16)) as Hex, root: ("0x" + "22".repeat(32)) as Hex };
const HIGH = { callGasLimit: 50_000n, verificationGasLimit: 700_000n, preVerificationGas: 160_000n };

async function ready() {
  const net = new FakeNet();
  const storage = new MemoryStorage();
  const w = newWallet(storage, net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  await w.planRotation(a.id);
  await w.exportBackup(PASS2);
  const root = (w as any).s.data.accounts[0].keys.find((k: any) => k.status === "active").root.slice(2);
  const acct = net.accounts.get(getAddress(a.address) as Address)!;
  return { net, storage, w, a, root, acct };
}

const signedCount = async (w: any, root: string) => Object.keys(((await w.s.leaves.load(root)).state?.signed) ?? {}).length;

describe("R-09: propose and cancel refuse a gas ceiling that cuts the estimate", () => {
  it("a proposal whose estimate is above the rotation ceiling signs nothing", async () => {
    const { net, w, a, root } = await ready();
    const sent = net.sent.length;
    const signed = await signedCount(w, root);
    net.estimate = async () => ({ ...HIGH });
    await expect(w.executeRotation(a.id)).rejects.toMatchObject({
      code: "GAS_LIMIT",
      message: expect.stringMatching(/proposal.*below the bundler's estimate.*verificationGasLimit.*Nothing was signed/s),
    });
    expect(net.sent.length).toBe(sent);
    expect(await signedCount(w, root)).toBe(signed);
  });

  it("a cancel whose estimate is above the rotation ceiling signs nothing", async () => {
    const { net, w, a, root, acct } = await ready();
    acct.pending = { ...FOREIGN, executeAfter: net.now + 3600 };
    const sent = net.sent.length;
    const signed = await signedCount(w, root);
    net.estimate = async () => ({ ...HIGH });
    await expect(w.cancelRotation(a.id)).rejects.toMatchObject({
      code: "GAS_LIMIT",
      message: expect.stringMatching(/cancel.*below the bundler's estimate.*preVerificationGas.*Nothing was signed/s),
    });
    expect(net.sent.length).toBe(sent);
    expect(await signedCount(w, root)).toBe(signed);
    expect(acct.pending).not.toBeNull();
  });

  it("an estimate under the ceiling is still signed, even when the margin is cut back to the ceiling", async () => {
    const { net, w, a } = await ready();
    net.estimate = async () => ({ callGasLimit: 50_000n, verificationGasLimit: 550_000n, preVerificationGas: 140_000n });
    const r = await w.executeRotation(a.id);
    expect(r.phase).toBe("proposed");
    const op = net.sent.at(-1)!;
    expect(op.verificationGasLimit).toBeGreaterThanOrEqual(550_000n);
    expect(op.verificationGasLimit).toBeLessThanOrEqual(600_000n);
    expect(op.preVerificationGas).toBeGreaterThanOrEqual(140_000n);
  });

  it("a proposal whose fallback the ceiling would cut signs nothing", async () => {
    const { net, w, a, root } = await ready();
    const saved = USEROP_GAS.defaults.propose.verificationGas;
    USEROP_GAS.defaults.propose.verificationGas = 700_000;
    try {
      const sent = net.sent.length;
      const signed = await signedCount(w, root);
      net.estimate = async () => { throw new CoreError("BUNDLER", "UserOperation reverted during simulation with reason: 0x4bd042b4"); };
      await expect(w.executeRotation(a.id)).rejects.toMatchObject({
        code: "GAS_LIMIT",
        message: expect.stringMatching(/proposal.*below the measured fallback.*verificationGasLimit.*Nothing was signed/s),
      });
      expect(net.sent.length).toBe(sent);
      expect(await signedCount(w, root)).toBe(signed);
    } finally {
      USEROP_GAS.defaults.propose.verificationGas = saved;
    }
  });

  it("a fallback above the ceiling is what the clamp would cut, so it is not a usable limit", () => {
    const fallback = { verificationGasLimit: 700_000n, callGasLimit: 50_000n, preVerificationGas: 90_000n };
    const clamped = clampGas("propose", fallback);
    expect(clamped.verificationGasLimit).toBeLessThan(fallback.verificationGasLimit);
  });
});
