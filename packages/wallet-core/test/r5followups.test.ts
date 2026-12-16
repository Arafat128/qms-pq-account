import { describe, expect, it } from "vitest";
import { ROTATION_MAX_CALL_GAS, ROTATION_MAX_PREVERIFICATION_GAS, ROTATION_MAX_VERIFICATION_GAS } from "../src/index.ts";
import type { Hex } from "viem";
import type { GasCaps, SelfBundler } from "../src/index.ts";
import { MemoryStorage } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

// Core follow-ups for the extension: immediate foreign flagging from getLeafUsage, GasCaps in the public types,
// setSelfBundler after unlock, and rotation gas inside the V2.3 per-field ceilings.
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };
let ctr = 1n;
const v = () => ctr++;

async function fresh(extra: any = {}) {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net, { reconcileOnUnlock: false, ...extra });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  return { net, storage, w, a };
}

describe("getLeafUsage flags complete-evidence foreign use at once", () => {
  it("a foreign use far above the counter is flagged by getLeafUsage, pauses sends, and stays acknowledged once acknowledged", async () => {
    const { net, w, a } = await fresh();
    net.markUsed(a.address, 0n, 900);
    const u = await w.getLeafUsage(a.id);
    expect(u.foreign).toContain(900);
    expect((await w.getForeignLeafAlert(a.id)).flagged).toContain(900);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
    await w.acknowledgeForeignLeaves(a.id, [900]);
    await w.getLeafUsage(a.id);
    expect((await w.getForeignLeafAlert(a.id)).flagged).toEqual([]);
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() })).status).toBe("included");
    expect(net.reuse).toEqual([]);
  }, 60_000);

  it("unverified use (logs unreadable) is reported but not flagged as foreign", async () => {
    const { net, w, a } = await fresh();
    net.dropNext = 1;
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    net.markUsed(a.address, 0n, r.leaf);
    (net as any).landedUserOps = async () => { throw new Error("logs unavailable"); };
    const u = await w.getLeafUsage(a.id);
    expect(u.foreign).toEqual([]);
    expect(u.unverified).toContain(r.leaf);
  }, 60_000);
});

describe("setSelfBundler", () => {
  const selfFor = (net: FakeNet) => {
    const self: SelfBundler & { n: number } = { address: "0x000000000000000000000000000000000000beef", n: 0,
      async submit(op) { self.n++; const d = net.dropNext; net.dropNext = 0; try { const h = await net.send(op); return { txHash: h as Hex, blockNumber: net.block, success: true }; } finally { net.dropNext = d; } } };
    return self;
  };
  const opts = { censorshipBlocks: 1, receiptTimeoutMs: 600 };

  it("refuses while locked, attaches after unlock, and is detached again by lock", async () => {
    const { net, storage, w, a } = await fresh(opts);
    const self = selfFor(net);
    w.lock();
    expect(() => w.setSelfBundler(self)).toThrow();
    await w.unlock(PASS);
    expect(() => w.setSelfBundler({ address: "nope", submit: self.submit } as any)).toThrow(/self-bundler/);
    w.setSelfBundler(self);
    net.dropNext = 1000;
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(r.status).toBe("included");
    expect(self.n).toBe(1);
    w.lock();
    await w.unlock(PASS);
    const r2 = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(r2.status).toBe("pending");
    expect(self.n).toBe(1);
    expect(net.reuse).toEqual([]);
    void storage;
  }, 60_000);

  it("null detaches it", async () => {
    const { net, w, a } = await fresh(opts);
    const self = selfFor(net);
    w.setSelfBundler(self);
    w.setSelfBundler(null);
    net.dropNext = 1000;
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() })).status).toBe("pending");
    expect(self.n).toBe(0);
  }, 60_000);
});

describe("rotation gas fits the PQAccountV2.3 per-field ceilings", () => {
  // Final V2.3 ceilings (ROTATION_MAX_* in constants.ts).
  const CEIL = { preVerificationGas: ROTATION_MAX_PREVERIFICATION_GAS, verificationGasLimit: ROTATION_MAX_VERIFICATION_GAS, callGasLimit: ROTATION_MAX_CALL_GAS };
  const within = (op: any) => {
    expect(op.preVerificationGas).toBeLessThanOrEqual(CEIL.preVerificationGas);
    expect(op.verificationGasLimit).toBeLessThanOrEqual(CEIL.verificationGasLimit);
    expect(op.callGasLimit).toBeLessThanOrEqual(CEIL.callGasLimit);
  };
  const isCall = (op: any, sel: string) => op.callData.slice(0, 10).toLowerCase() === sel;

  it("propose, cancel and finalize ops as signed (after the EIP-7623 floor fit) stay under every ceiling", async () => {
    const { net, w, a } = await fresh();
    const { encodeFunctionData } = await import("viem");
    const { ACCOUNT_ABI } = await import("../src/index.ts");
    const sel = (f: string, args: unknown[] = []) => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: f as any, args: args as any }).slice(0, 10);
    const zero32 = ("0x" + "00".repeat(32)) as Hex, zero16 = ("0x" + "00".repeat(16)) as Hex;
    const P = sel("proposeKeyRotation", [zero16, zero32]), C = sel("cancelKeyRotation");
    await w.executeRotation(a.id, { allowStaleBackup: true });
    await w.cancelRotation(a.id);
    await w.executeRotation(a.id, { allowStaleBackup: true });
    net.now += 172800;
    await w.executeRotation(a.id, { allowStaleBackup: true });
    const rot = net.sent.filter((o) => !isCall(o, sel("execute", [RECIPIENT, 0n, "0x"])));
    expect(rot.some((o) => isCall(o, P))).toBe(true);
    expect(rot.some((o) => isCall(o, C))).toBe(true);
    expect(rot.length).toBeGreaterThanOrEqual(4);
    for (const op of rot) within(op);
  }, 120_000);

  it("GasCaps is part of the public types", () => {
    const g: Partial<GasCaps> = {};
    expect(g).toEqual({});
  });
});
