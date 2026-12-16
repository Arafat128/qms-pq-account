import { describe, expect, it } from "vitest";
import { encodeFunctionData, toFunctionSelector } from "viem";
import { ACCOUNT_ABI, ROTATION_MAX_CALL_GAS, ROTATION_MAX_PREVERIFICATION_GAS, ROTATION_MAX_VERIFICATION_GAS } from "../src/index.ts";
import { loadRotationOps } from "../src/rotops.ts";
import { MemoryStorage } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

// PQAccountV2.3 final per-field rotation gas ceilings: finalize is clamped to them (or refused when the bundler
// estimate itself is above one), and a proposal for an undeployed account is refused before anything is signed.
let ctr = 1n;
const v = () => ctr++;
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };
const sel = (f: string, args: unknown[] = []) => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: f as any, args: args as any }).slice(0, 10);

async function readyToFinalize() {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  expect((await w.executeRotation(a.id, { allowStaleBackup: true })).phase).toBe("proposed");
  net.now += 172800;
  expect((await w.planRotation(a.id)).phase).toBe("ready");
  return { net, storage, w, a };
}
const FSEL = (() => { const abi = (ACCOUNT_ABI as readonly any[]).find((x) => x.type === "function" && x.name === "finalizeKeyRotation"); return toFunctionSelector(abi); })();
const finalizeOps = (net: FakeNet) => net.sent.filter((o) => o.callData.slice(0, 10).toLowerCase() === FSEL.toLowerCase());

describe("finalize gas is held to the final V2.3 per-field ceilings", () => {
  it("the ceilings are the final named constants", () => {
    expect([ROTATION_MAX_VERIFICATION_GAS, ROTATION_MAX_CALL_GAS, ROTATION_MAX_PREVERIFICATION_GAS]).toEqual([600_000n, 200_000n, 150_000n]);
  });

  it("margins above a ceiling are clamped to it when the estimate is under it", async () => {
    const { net, w, a } = await readyToFinalize();
    // Margins: call 50k*1.2+10k = 70k, PVG 140k*1.1 = 154k -> clamped to 150k, verification 550k*1.2 = 660k -> 600k.
    net.estimate = async () => ({ callGasLimit: 50_000n, verificationGasLimit: 550_000n, preVerificationGas: 140_000n });
    expect((await w.executeRotation(a.id, { allowStaleBackup: true })).phase).toBe("finalized");
    const [f] = finalizeOps(net);
    expect(f.preVerificationGas).toBe(ROTATION_MAX_PREVERIFICATION_GAS);
    expect(f.verificationGasLimit).toBeLessThanOrEqual(ROTATION_MAX_VERIFICATION_GAS);
    expect(f.verificationGasLimit).toBeGreaterThanOrEqual(550_000n);
    expect(f.callGasLimit).toBeLessThanOrEqual(ROTATION_MAX_CALL_GAS);
  }, 60_000);

  for (const [name, est] of [
    ["verificationGasLimit", { callGasLimit: 50_000n, verificationGasLimit: 600_001n, preVerificationGas: 60_000n }],
    ["callGasLimit", { callGasLimit: 200_001n, verificationGasLimit: 400_000n, preVerificationGas: 60_000n }],
    ["preVerificationGas", { callGasLimit: 50_000n, verificationGasLimit: 400_000n, preVerificationGas: 150_001n }],
  ] as const) {
    it("refuses with GAS_LIMIT before signing when the bundler's " + name + " estimate is above the ceiling", async () => {
      const { net, storage, w, a } = await readyToFinalize();
      const sent = net.sent.length;
      const pendingRoot = (w as any).s.data.accounts[0].keys.find((k: any) => k.status === "pending").root;
      net.estimate = async () => ({ ...est });
      await expect(w.executeRotation(a.id, { allowStaleBackup: true })).rejects.toMatchObject({ code: "GAS_LIMIT", message: expect.stringContaining(name) });
      expect(net.sent.length).toBe(sent);
      expect(await loadRotationOps(storage, pendingRoot.slice(2))).toEqual([]);
      const st = await (w as any).s.leaves.load(pendingRoot.slice(2));
      expect(Object.keys(st.state?.signed ?? {})).toEqual([]);
    }, 60_000);
  }

  it("after a refusal, a lower estimate lets the same finalize go through", async () => {
    const { net, w, a } = await readyToFinalize();
    net.estimate = async () => ({ callGasLimit: 50_000n, verificationGasLimit: 700_000n, preVerificationGas: 60_000n });
    expect(await code(w.executeRotation(a.id, { allowStaleBackup: true }))).toBe("GAS_LIMIT");
    net.estimate = async () => ({ callGasLimit: 50_000n, verificationGasLimit: 400_000n, preVerificationGas: 60_000n });
    expect((await w.executeRotation(a.id, { allowStaleBackup: true })).phase).toBe("finalized");
    expect(finalizeOps(net)).toHaveLength(1);
  }, 60_000);
});

describe("a proposal for an undeployed account is refused", () => {
  it("executeRotation says to deploy first, signs nothing, and works after deployment", async () => {
    const net = new FakeNet(), storage = new MemoryStorage();
    const w = newWallet(storage, net, { reconcileOnUnlock: false });
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    await expect(w.executeRotation(a.id, { allowStaleBackup: true })).rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringMatching(/not deployed yet.*deploy the account first/) });
    expect(net.sent).toHaveLength(0);
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect((await w.executeRotation(a.id, { allowStaleBackup: true })).phase).toBe("proposed");
    for (const op of net.sent.slice(1)) expect(op.verificationGasLimit).toBeLessThanOrEqual(ROTATION_MAX_VERIFICATION_GAS);
  }, 60_000);
});
