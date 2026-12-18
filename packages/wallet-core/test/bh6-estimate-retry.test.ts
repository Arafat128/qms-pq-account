// BH-6 I1: a bundler HTTP 5xx on the gas estimate (Alto answering with a server error when its own RPC call failed) is
// retried once before anything is signed; other bundler errors are not retried.
import { describe, expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { CoreError, isNothingSigned } from "../src/errors.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

const H500 = "eth_estimateUserOperationGas: HTTP 500, Unknown error, could not parse simulate validation result.";

async function setup(failures: (string | null)[]) {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { dailyLimitWei: 10n ** 17n });
  let calls = 0;
  const real = net.estimate.bind(net);
  net.estimate = async () => { calls++; const f = failures.shift(); if (f) throw new CoreError("BUNDLER", f); return real(); };
  return { w, a, net, calls: () => calls };
}

describe("BH-6 I1: estimate retry", () => {
  it("retries once after an HTTP 500 estimate failure and succeeds", async () => {
    const { w, a, calls } = await setup([H500]);
    const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(q.callGasLimit).toBeGreaterThan(0n);
    expect(calls()).toBe(2);
  });
  it("gives up after the second HTTP 500, and the error is marked as before signing", async () => {
    const { w, a, calls } = await setup([H500, H500, H500]);
    const err = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }).catch((e) => e);
    expect(err).toMatchObject({ code: "BUNDLER" });
    expect(isNothingSigned(err)).toBe(true);
    expect(calls()).toBe(2);
  });
  it("does not retry a JSON-RPC refusal", async () => {
    const { w, a, calls } = await setup(["eth_estimateUserOperationGas: AA23 reverted", "eth_estimateUserOperationGas: AA23 reverted"]);
    await expect(w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).rejects.toMatchObject({ code: "BUNDLER" });
    expect(calls()).toBe(1);
  });
  it("a failure after signing is not marked as before signing", async () => {
    const { w, a, net } = await setup([]);
    net.send = async () => { throw new CoreError("BUNDLER", "eth_sendUserOperation: HTTP 500"); };
    const err = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }).catch((e) => e);
    expect(err).toMatchObject({ status: "pending" });
    expect(isNothingSigned(err)).toBe(false);
  });
  it("retries pre-signing gasPrice on HTTP 503 cold-start and succeeds once the bundler wakes up", async () => {
    const { w, a, net } = await setup([]);
    let priceCalls = 0;
    const realPrice = net.gasPrice.bind(net);
    net.gasPrice = async () => {
      priceCalls++;
      if (priceCalls === 1) throw new CoreError("BUNDLER", "pimlico_getUserOperationGasPrice: HTTP 503 with a reply that is not JSON; nothing was signed");
      return realPrice();
    };
    const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(q.callGasLimit).toBeGreaterThan(0n);
    expect(priceCalls).toBe(2);
  });
  it("retries pre-signing estimate up to twice on HTTP 503 cold-start and never retries eth_sendUserOperation", async () => {
    const { w, a, net, calls } = await setup([
      "eth_estimateUserOperationGas: HTTP 503 with a reply that is not JSON; nothing was signed",
      "eth_estimateUserOperationGas: HTTP 502 with a reply that is not JSON; nothing was signed",
    ]);
    const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(q.callGasLimit).toBeGreaterThan(0n);
    expect(calls()).toBe(3);

    let sendCalls = 0;
    net.send = async () => { sendCalls++; throw new CoreError("BUNDLER", "eth_sendUserOperation: HTTP 503 with a reply that is not JSON"); };
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(r.status).toBe("pending");
    expect(sendCalls).toBe(1);
  }, 15_000);
});
