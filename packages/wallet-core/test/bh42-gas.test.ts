// BH-42 K7-01: a successful but tiny bundler estimate must not get a UserOp signed below the measured gas it needs.
import { describe, expect, it } from "vitest";
import { getAddress, type Address, type Hex } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { USEROP_GAS } from "../src/useropGas.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

const TINY = { callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n };
const M = USEROP_GAS.measured;

async function fresh() {
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  return { net, w, a };
}

describe("BH-42 K7-01: tiny successful estimate", () => {
  it("ordinary send is not signed below the measured send gas", async () => {
    const { net, w, a } = await fresh();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }); // deploy first
    net.estimate = async () => ({ ...TINY });
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }).catch((e) => console.log("send refused:", e.code, e.message));
    const op = net.sent.at(-1)!;
    console.log("send signed gas", op.verificationGasLimit, op.callGasLimit, op.preVerificationGas);
    expect(op.verificationGasLimit).toBeGreaterThanOrEqual(BigInt(M.send.verificationGas));
    expect(op.callGasLimit).toBeGreaterThanOrEqual(BigInt(M.send.callGas));
    expect(op.preVerificationGas).toBeGreaterThanOrEqual(BigInt(M.send.preVerificationGas));
  });

  it("swap-sized call is not signed below the measured swap call gas", async () => {
    const { net, w, a } = await fresh();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    net.estimate = async () => ({ verificationGasLimit: 260_000n, callGasLimit: 1n, preVerificationGas: 95_000n });
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }).catch((e) => console.log("send refused:", e.code, e.message));
    const op = net.sent.at(-1)!;
    console.log("low call signed gas", op.verificationGasLimit, op.callGasLimit, op.preVerificationGas);
    expect(op.callGasLimit).toBeGreaterThanOrEqual(BigInt(M.send.callGas));
  });

  it("rotation proposal is not signed below the measured propose gas", async () => {
    const { net, w, a } = await fresh();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    net.estimate = async () => ({ ...TINY });
    const before = net.sent.length;
    const r = await w.executeRotation(a.id).catch((e) => { console.log("propose refused:", e.code, e.message); return null; });
    const op = net.sent.length > before ? net.sent.at(-1)! : null;
    console.log("propose result", r && (r as any).phase, op && [op.verificationGasLimit, op.callGasLimit, op.preVerificationGas].map(String).join(" "));
    if (!op) return; // refused before signing is acceptable
    expect(op.verificationGasLimit).toBeGreaterThanOrEqual(BigInt(M.propose.verificationGas));
    expect(op.preVerificationGas).toBeGreaterThanOrEqual(BigInt(M.propose.preVerificationGas));
  });

  it("honest estimate is unchanged by any floor", async () => {
    const { net, w, a } = await fresh();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    net.estimate = async () => ({ callGasLimit: 50_000n, verificationGasLimit: 400_000n, preVerificationGas: 95_000n });
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    const op = net.sent.at(-1)!;
    console.log("honest signed gas", op.verificationGasLimit, op.callGasLimit, op.preVerificationGas);
    expect(op.verificationGasLimit).toBe(480_000n);
  });
});
