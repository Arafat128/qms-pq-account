
// Free-plan bundler cold start: pre-signing gasPrice()/estimate() retry 502/503/504, timeouts and unreachable
// endpoints over about 64 s (8 retries), while eth_sendUserOperation is never retried (R4-06).
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { CoreError } from "../src/errors.ts";
import { setPreSignRetrySleep } from "../src/wallet.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

const SCHEDULE = [2000, 4000, 6000, 8000, 10000, 10000, 12000, 12000];
const cold = (m: string) => m + ": HTTP 503 with a reply that is not JSON; nothing was signed";

async function setup() {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { dailyLimitWei: 10n ** 17n });
  const delays: number[] = [];
  setPreSignRetrySleep(async (ms) => { delays.push(ms); });
  return { w, a, net, delays };
}
afterEach(() => setPreSignRetrySleep(null));

describe("pre-signing cold-start retries", () => {
  it("retries gasPrice across the stretched schedule and succeeds when the bundler wakes", async () => {
    const { w, a, net, delays } = await setup();
    let calls = 0;
    const real = net.gasPrice.bind(net);
    net.gasPrice = async () => {
      calls++;
      if (calls <= 6) throw new CoreError("BUNDLER", calls % 2 ? cold("pimlico_getUserOperationGasPrice") : "pimlico_getUserOperationGasPrice: could not reach the endpoint");
      return real();
    };
    const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(q.callGasLimit).toBeGreaterThan(0n);
    expect(calls).toBe(7);
    expect(delays).toEqual(SCHEDULE.slice(0, 6));
  });

  it("retries estimate on 502/504 and timeouts for the full 64 s schedule, then gives up before signing", async () => {
    const { w, a, net, delays } = await setup();
    const msgs = [
      "eth_estimateUserOperationGas: HTTP 502 with a reply that is not JSON; nothing was signed",
      "eth_estimateUserOperationGas: HTTP 504",
      "eth_estimateUserOperationGas: the RPC endpoint did not answer before the timeout; nothing was signed",
    ];
    let calls = 0;
    net.estimate = async () => { throw new CoreError("BUNDLER", msgs[calls++ % msgs.length]); };
    await expect(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).rejects.toMatchObject({ code: "BUNDLER" });
    expect(calls).toBe(SCHEDULE.length + 1);
    expect(delays).toEqual(SCHEDULE);
    expect(delays.reduce((s, d) => s + d, 0)).toBe(64_000);
  });

  it("never retries eth_sendUserOperation on a cold-start error", async () => {
    const { w, a, net, delays } = await setup();
    let sends = 0;
    net.send = async () => { sends++; throw new CoreError("BUNDLER", "eth_sendUserOperation: HTTP 503 with a reply that is not JSON"); };
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(r.status).toBe("pending");
    expect(sends).toBe(1);
    expect(delays).toEqual([]);
  });

  it("still retries an estimate HTTP 500 exactly once, after 750 ms", async () => {
    const { w, a, net, delays } = await setup();
    let calls = 0;
    net.estimate = async () => { calls++; throw new CoreError("BUNDLER", "eth_estimateUserOperationGas: HTTP 500, Unknown error"); };
    await expect(w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).rejects.toMatchObject({ code: "BUNDLER" });
    expect(calls).toBe(2);
    expect(delays).toEqual([750]);
  });

  it("does not retry a JSON-RPC refusal of the estimate", async () => {
    const { w, a, net, delays } = await setup();
    let calls = 0;
    net.estimate = async () => { calls++; throw new CoreError("BUNDLER", "eth_estimateUserOperationGas: AA23 reverted"); };
    await expect(w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).rejects.toMatchObject({ code: "BUNDLER" });
    expect(calls).toBe(1);
    expect(delays).toEqual([]);
  });
});
