import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { MemoryStorage, STORAGE_KEYS } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { CrashError, CrashingStorage, PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

// Production skip spans, so the property also covers the random restore/resync skips.
const JITTER = { restoreSkipSpan: 128, resyncJitterSpan: 32 };

let ctr = 1n;
const v = () => ctr++;
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? (e instanceof CrashError ? "CRASH" : String(e)); } };

async function setup() {
  const storage = new CrashingStorage(), net = new FakeNet();
  const w = newWallet(storage, net);
  await w.createVault(PASS);
  const a = await w.createAccount("A");
  return { storage, net, w, a };
}

describe("one-time leaves across crashes, restores and concurrency", () => {
  it("sends sequential leaves and deploys the account on the first UserOp", async () => {
    const { net, w, a } = await setup();
    const r1 = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(r1).toMatchObject({ leaf: 0, status: "included", deployedAccount: true });
    const r2 = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: "2", data: "0x" });
    expect(r2).toMatchObject({ leaf: 1, status: "included", deployedAccount: false });
    expect((await w.getLeafStatus(a.id))).toMatchObject({ used: 2, total: 1024, warn: false });
    expect(net.reuse).toEqual([]);
  });

  it("crash after reserving, before binding: that leaf is burned, never signed, and the next send moves on", async () => {
    const { storage, net, w, a } = await setup();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    storage.sets = 0; storage.crashAt = 3;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 100n }))).toBe("CRASH");
    storage.crashAt = Infinity;
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    const r = await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(r.leaf).toBe(2);
    expect(net.sent.map((o) => Number(o.nonce >> 64n))).toEqual([0, 2]);
    expect(net.reuse).toEqual([]);
  });

  it("crash after binding but before the bundler saw it: no different message is ever signed at that leaf", async () => {
    const { storage, net, w, a } = await setup();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    net.offline = false;
    const realSend = net.send.bind(net);
    net.send = async () => { throw new CrashError("crash right after signing"); };
    // R4-06: an unexplained failure after signing may have reached the bundler, so the send is pending, not an error.
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 5n })).status).toBe("pending");
    net.send = realSend;
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    const r = await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 6n });
    expect(r.leaf).toBe(2);
    expect(net.reuse).toEqual([]);
  });

  it("restored (rolled-back) storage is caught by the chain scan on unlock and skips past used leaves + margin", async () => {
    const { storage, net, w, a } = await setup();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    const snapshot = new Map(storage.inner.data);
    for (let i = 0; i < 4; i++) await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: BigInt(1000 + i) });
    storage.inner.data.clear();
    for (const [k, v] of snapshot) storage.inner.data.set(k, v);
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    expect((await w2.getLeafStatus(a.id)).used).toBe(1);
    // R5-1: a rollback is indistinguishable from another signer, so the rolled-back leaves are flagged first.
    expect(await code(w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
    expect((await w2.getForeignLeafAlert(a.id)).flagged).toEqual([1, 2, 3, 4]);
    expect(await w2.acknowledgeForeignLeaves(a.id)).toBe(4);
    const r = await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(r.leaf).toBe(5 + 32);
    expect(net.reuse).toEqual([]);
  });

  it("rollback during a session (another device used leaves) is caught by the pre-sign guard; nothing is signed", async () => {
    const { net, w, a } = await setup();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    net.markUsed(a.address, 0n, 3);
    const before = net.sent.length;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("ROLLBACK_DETECTED");
    expect(net.sent.length).toBe(before);
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
    expect(net.sent.length).toBe(before);
    expect(await w.acknowledgeForeignLeaves(a.id)).toBe(1);
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(r.leaf).toBe(4 + 32);
    expect(net.reuse).toEqual([]);
  });

  it("lost or tampered leaf state falls back to the chain plus margin", async () => {
    const { storage, net, w, a } = await setup();
    for (let i = 0; i < 3; i++) await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: BigInt(1000 + i) });
    net.dropNext = 1;
    const pending = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(pending.status).toBe("pending");
    for (const k of [...storage.inner.data.keys()]) if (k.startsWith("qms-pq/leaf/")) storage.inner.data.delete(k);
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    expect((await w2.getLeafStatus(a.id)).state).toBe("missing");
    // R5 review: lost records fail closed; recovery rebinds stored ops (the dropped send) and re-syncs from the chain.
    expect(await code(w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("LEAF_STATE");
    const rec1 = await w2.recoverLeafState(a.id);
    expect(rec1.keys[0].rebound).toEqual([pending.leaf]);
    expect(rec1.keys[0].blockedProposeLeaves).toEqual([1008, 1009, 1010, 1011, 1012, 1013, 1014, 1015]);
    expect(await code(w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("FOREIGN_SIGNER");
    expect(await w2.acknowledgeForeignLeaves(a.id)).toBe(3);
    const r = await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(r.leaf).toBe(4 + 32);
    const root = [...storage.inner.data.keys()].find((k) => k.endsWith("/a"))!;
    const rec = JSON.parse(storage.inner.data.get(root)!);
    rec.next = 0;
    storage.inner.data.set(root, JSON.stringify(rec));
    const w3 = newWallet(storage, net);
    await w3.unlock(PASS);
    expect((await w3.getLeafStatus(a.id)).state).toBe("unclear");
    expect(await code(w3.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("LEAF_STATE");
    await w3.recoverLeafState(a.id, { keepUnprovenProposeLeaves: true });
    const r3 = await w3.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(r3.leaf).toBe(36 + 1 + 32);
    expect(net.reuse).toEqual([]);
  });

  it("concurrent sends from two instances on the same storage never share a leaf", async () => {
    const { storage, net, w, a } = await setup();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    const rs = await Promise.all([10, 11, 12, 13].map((i) => (i % 2 ? w : w2).buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: BigInt(i) })));
    const leaves = rs.map((r) => r.leaf);
    expect(new Set(leaves).size).toBe(4);
    expect(net.reuse).toEqual([]);
  });

  it("refuses to sign when the RPC's EntryPoint hash differs from the locally computed one", async () => {
    const { net, w, a } = await setup();
    net.lieAboutHash = true;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() }))).toBe("CHAIN");
    expect(net.sent.length).toBe(0);
  });

  it("estimate returns exactly the gas the next send uses, and consumes no leaf", async () => {
    const { net, w, a } = await setup();
    const req = { accountId: a.id, to: RECIPIENT, valueWei: 5n };
    const q = await w.estimate(req);
    expect(q).toMatchObject({ leaf: 0, deploysAccount: true });
    expect(q.totalGas).toBe(q.callGasLimit + q.verificationGasLimit + q.preVerificationGas);
    expect(q.maxCostWei).toBe(q.totalGas * q.maxFeePerGas);
    expect((await w.getLeafStatus(a.id)).used).toBe(0);
    await w.buildAndSend(req);
    const op = net.sent[0];
    expect([op.callGasLimit, op.verificationGasLimit, op.preVerificationGas, op.maxFeePerGas]).toEqual([q.callGasLimit, q.verificationGasLimit, q.preVerificationGas, q.maxFeePerGas]);
    expect((await w.estimate(req)).deploysAccount).toBe(false);
  });

  it("validates inputs", async () => {
    const { w, a } = await setup();
    expect(await code(w.buildAndSend({ accountId: a.id, to: "0x123", valueWei: v() }))).toBe("INVALID_INPUT");
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: -1n }))).toBe("INVALID_INPUT");
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v(), data: "0xabc" as any }))).toBe("INVALID_INPUT");
    expect(await code(w.buildAndSend({ accountId: "nope", to: RECIPIENT, valueWei: v() }))).toBe("NOT_FOUND");
    const rotate = "0x" + "bf".repeat(4) + "00".repeat(64);
    expect(await code(w.buildAndSend({ accountId: a.id, to: a.address, valueWei: 0n, data: rotate as any }))).toBe("INVALID_INPUT");
    expect(await code(w.buildAndSend({ accountId: a.id, to: a.address.toLowerCase(), valueWei: 0n, data: rotate as any }))).toBe("INVALID_INPUT");
  });

  it("property: random crashes, restarts and storage rollbacks never reuse a leaf", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.oneof(
        fc.record({ t: fc.constant("send" as const), crashAt: fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }), drop: fc.boolean() }),
        fc.record({ t: fc.constant("restart" as const) }),
        fc.record({ t: fc.constant("rollback" as const) }),
        fc.record({ t: fc.constant("foreign" as const), ahead: fc.integer({ min: 0, max: 40 }) }),
      ), { minLength: 3, maxLength: 9 }),
      async (steps) => {
        const storage = new CrashingStorage(), net = new FakeNet();
        let w = newWallet(storage, net, JITTER);
        await w.createVault(PASS);
        const a = await w.createAccount("P");
        const snaps: Map<string, string>[] = [];
        let value = 0n, lastDrop = -1;
        for (const s of steps) {
          if (s.t === "send") {
            snaps.push(new Map(storage.inner.data));
            if (s.drop) { net.dropNext = 1; lastDrop = snaps.length - 1; }
            storage.sets = 0; storage.crashAt = s.crashAt ?? Infinity;
            try { await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: ++value }); }
            catch (e) { if (!(e instanceof CrashError) && !["ROLLBACK_DETECTED", "LEAF_STATE", "FOREIGN_SIGNER"].includes((e as any).code)) throw e; }
            storage.crashAt = Infinity; net.dropNext = 0;
          } else if (s.t === "foreign") {
            const used = [...net.nonces.keys()].filter((k) => k.startsWith(a.address)).length;
            net.markUsed(a.address, 0n, Math.min(1000, used + s.ahead));
          } else {
            // Storage rollback to a point after the last never-included signature (see README: residual risk).
            const eligible = snaps.slice(lastDrop + 1);
            if (s.t === "rollback" && eligible.length) {
              const snap = eligible[Math.floor(eligible.length / 2)];
              const vault = storage.inner.data.get(STORAGE_KEYS.vault)!;
              storage.inner.data.clear();
              for (const [k, v] of snap) storage.inner.data.set(k, v);
              storage.inner.data.set(STORAGE_KEYS.vault, vault);
            }
            w = newWallet(storage, net, JITTER);
            await w.unlock(PASS);
          }
          expect(net.reuse).toEqual([]);
        }
        let sentFinal = false;
        for (let i = 0; i < 5 && !sentFinal; i++) {
          try { await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: ++value }); sentFinal = true; } catch (e) {
            const c = (e as any).code;
            if (c === "FOREIGN_SIGNER") await w.acknowledgeForeignLeaves(a.id);
            else if (c !== "ROLLBACK_DETECTED") throw e;
          }
        }
        expect(sentFinal).toBe(true);
        expect(net.reuse).toEqual([]);
      }), { numRuns: 15 });
  }, 600_000);
});
