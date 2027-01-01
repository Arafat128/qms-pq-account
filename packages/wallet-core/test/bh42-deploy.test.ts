// BH-42 K7-03: the first send (account deployment) must not be signed below the deploy verification floor.
import { expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { VERIFICATION_GAS_WITH_DEPLOY } from "../src/constants.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

it("deployment is not signed below VERIFICATION_GAS_WITH_DEPLOY when the estimate is tiny", async () => {
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  net.estimate = async () => ({ callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n });
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }).catch(() => undefined);
  const op = net.sent.at(-1);
  expect(op).toBeDefined();
  expect(op!.verificationGasLimit).toBeGreaterThanOrEqual(VERIFICATION_GAS_WITH_DEPLOY);
});

it("deployment is not signed below VERIFICATION_GAS_WITH_DEPLOY when the estimate is a low success (400k)", async () => {
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }).catch(() => undefined);
  const op = net.sent.at(-1);
  expect(op).toBeDefined();
  expect(op!.verificationGasLimit).toBeGreaterThanOrEqual(VERIFICATION_GAS_WITH_DEPLOY);
});
