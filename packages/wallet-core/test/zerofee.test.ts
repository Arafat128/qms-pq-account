import { describe, expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };

async function setup() {
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  return { net, w, a };
}

describe("zero-fee guard (PQAccountV2.1 rejects maxFeePerGas 0 without a paymaster)", () => {
  it("never builds, signs or sends a UserOp when the bundler quotes maxFeePerGas 0", async () => {
    const { net, w, a } = await setup();
    const sent = net.sent.length;
    const used = (await w.getLeafStatus(a.id)).used;
    net.maxFee = 0n;
    expect(await code(w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("ZERO_FEE");
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("ZERO_FEE");
    expect(await code(w.planRotation(a.id).then(() => w.exportBackup(PASS)).then(() => w.executeRotation(a.id)))).toBe("ZERO_FEE");
    expect(net.sent.length).toBe(sent);
    expect((await w.getLeafStatus(a.id)).used).toBe(used);
    net.maxFee = 1_000_000_000n;
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("included");
  });

  it("refuses a negative maxFeePerGas and a missing or malformed fee quote", async () => {
    const { net, w, a } = await setup();
    net.maxFee = -1n;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("ZERO_FEE");
    net.gasPrice = async () => ({ maxFeePerGas: undefined as any, maxPriorityFeePerGas: 1n });
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("ZERO_FEE");
    net.gasPrice = async () => ({ maxFeePerGas: "abc" as any, maxPriorityFeePerGas: 1n });
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("ZERO_FEE");
    net.gasPrice = async () => ({ maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 0n });
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("included");
  });

  it("fakenet rejects a zero-fee UserOp like the contract", async () => {
    const { net } = await setup();
    const op = { ...net.sent[0], factory: undefined, factoryData: undefined, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
    await expect(net.send(op)).rejects.toThrow(/zero maxFeePerGas/);
  });
});