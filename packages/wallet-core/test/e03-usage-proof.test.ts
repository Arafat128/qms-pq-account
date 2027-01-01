// E-03: a usage report that no transaction on chain backs up must not move the leaf counter or end a key.
import { describe, expect, it } from "vitest";
import { newWallet, PASS, RECIPIENT } from "./helpers/util.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { MemoryStorage } from "../src/storage.ts";

const v = () => 1000n;
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as { code?: string }).code ?? String(e));

async function fresh() {
  const net = new FakeNet();
  const storage = new MemoryStorage();
  const w = newWallet(storage, net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
  return { net, storage, w, a };
}

/** The RPC says every ordinary leaf is used; the chain's events (the truth) are unchanged. */
function lieAllUsed(net: FakeNet) {
  const real = net.leafUsage.bind(net);
  net.leafUsage = async (_a, _e, qs) => qs.map((q) => q < 1008);
  return () => { net.leafUsage = real; };
}

describe("E-03: leaf usage claims need proof", () => {
  it("one false 'all used' answer signs nothing, moves nothing, and sends resume when the RPC is honest again", async () => {
    const { net, w, a } = await fresh();
    const before = (await w.getLeafStatus(a.id)).used;
    const honest = lieAllUsed(net);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("CHAIN_UNCONFIRMED");
    expect((await w.getLeafStatus(a.id)).used).toBe(before);
    honest();
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(r.status).toBe("included");
    expect(r.leaf).toBe(before);
    expect((await w.getLeafStatus(a.id)).mustRotate).toBe(false);
    expect(net.reuse).toEqual([]);
  });

  it("the same false answer during the first sync after unlock moves nothing", async () => {
    const { net, storage, a } = await fresh();
    const w2 = newWallet(storage, net, { reconcileOnUnlock: false });
    await w2.unlock(PASS);
    const before = (await w2.getLeafStatus(a.id)).used;
    const honest = lieAllUsed(net);
    expect(await code(w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("CHAIN_UNCONFIRMED");
    honest();
    expect((await w2.getLeafStatus(a.id)).used).toBe(before);
    expect((await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() })).leaf).toBe(before);
  });

  it("a reader that cannot show events still refuses a large unproven jump, and still refuses to sign a leaf reported used", async () => {
    const { net, w, a } = await fresh();
    (net as unknown as { leafUseEvidence?: unknown }).leafUseEvidence = undefined;
    const before = (await w.getLeafStatus(a.id)).used;
    net.markUsed(a.address, 0n, 500);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("CHAIN_UNCONFIRMED");
    expect((await w.getLeafStatus(a.id)).used).toBe(before);
  });

  it("real use by another signer, backed by its event, still resyncs and flags as before", async () => {
    const { net, w, a } = await fresh();
    for (let q = 1; q <= 12; q++) net.markUsed(a.address, 0n, q);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("ROLLBACK_DETECTED");
    expect((await w.getLeafStatus(a.id)).used).toBeGreaterThan(12);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
    expect(net.reuse).toEqual([]);
  });

  it("a small unproven jump is still made, so a device that cannot read logs keeps working", async () => {
    const { net, w, a } = await fresh();
    (net as unknown as { leafUseEvidence?: unknown }).leafUseEvidence = undefined;
    net.markUsed(a.address, 0n, 2);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("ROLLBACK_DETECTED");
    expect((await w.getLeafStatus(a.id)).used).toBeGreaterThan(2);
  });
});
