import { describe, expect, it } from "vitest";
import { encodeFunctionData, getAddress, hexToBytes, toHex, type Address, type Hex } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { ACCOUNT_ABI, nonceForLeaf, userOpHash, type UserOperationV07 } from "../src/userop.ts";
import { WALLET_LMS, WALLET_LMOTS, buildTree, lmsSignAt } from "../src/lms.ts";
import { RpcChainReader, USER_OPERATION_EVENT_TOPIC } from "../src/chain.ts";
import { landedByLeaf, landedIsOurs } from "../src/wallet.ts";
import { ENTRYPOINT_V07 } from "../src/constants.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

const THIEF = "0x00000000000000000000000000000000000000bb" as Address;
const steal = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: [THIEF, 5n * 10n ** 14n, "0x"] });

async function setup() {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { dailyLimitWei: 10n ** 17n });
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  const k = (w as any).s.data.accounts.find((x: any) => x.id === a.id).keys.find((x: any) => x.status === "active");
  return { net, storage, w, a, key: { I: k.I as Hex, seed: new Uint8Array(k.seed) } };
}

async function thief(net: FakeNet, key: { I: Hex; seed: Uint8Array }, a: any, q: number, callData: Hex) {
  const I = hexToBytes(key.I);
  const op: UserOperationV07 = {
    sender: a.address, nonce: nonceForLeaf(0n, q), callData, signature: "0x",
    callGasLimit: 60_000n, verificationGasLimit: 320_000n, preVerificationGas: 60_000n,
    maxFeePerGas: net.maxFee, maxPriorityFeePerGas: net.maxFee,
  };
  const hash = userOpHash(op, 19480);
  op.signature = toHex(lmsSignAt(I, key.seed, buildTree(I, key.seed, WALLET_LMS, WALLET_LMOTS), q, hexToBytes(hash), WALLET_LMS, WALLET_LMOTS, 4));
  return net.send(op);
}

describe("R4-03: getLeafUsage attributes a used leaf by the landed userOpHash", () => {
  it("our own sends, including a reverted one, are not foreign", async () => {
    const { net, w, a } = await setup();
    const s1 = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    // A send to the EntryPoint is included but reverts; its leaf is still used by our own op.
    const s2 = await w.buildAndSend({ accountId: a.id, to: ENTRYPOINT_V07, valueWei: 0n }).catch((e) => e);
    const u = await w.getLeafUsage(a.id);
    expect(s1.status).toBe("included");
    expect(u.usedOnChain).toContain(s1.leaf);
    expect(u.foreign).toEqual([]);
    expect(u.attributed).toBe(true);
    expect(net.landed.length).toBeGreaterThanOrEqual(2);
    void s2;
  });

  it("a thief op that front-runs our op on the same leaf is foreign", async () => {
    const { net, w, a, key } = await setup();
    const orig = net.send.bind(net);
    let armed = true, stolen = -1;
    net.send = async (op: UserOperationV07) => {
      if (!armed) return orig(op);
      armed = false;
      stolen = Number((op.nonce >> 64n) & 0xffffffffn);
      await thief(net, key, a, stolen, steal);
      return userOpHash({ ...op, signature: "0x" }, 19480); // accepted by the bundler, never included
    };
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    net.send = orig;
    expect(r.status).toBe("pending");
    expect(stolen).toBe(r.leaf);
    const u = await w.getLeafUsage(a.id);
    expect(u.signedHere).toContain(stolen);
    expect(u.usedOnChain).toContain(stolen);
    expect(u.foreign).toEqual([stolen]);
  });

  it("a thief op on a leaf we bound whose op was dropped (pending) is foreign", async () => {
    const { net, w, a, key } = await setup();
    net.dropNext = 1;
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(r.status).toBe("pending");
    expect((await w.getLeafUsage(a.id)).foreign).toEqual([]);
    await thief(net, key, a, r.leaf, steal);
    const u = await w.getLeafUsage(a.id);
    expect(u.foreign).toEqual([r.leaf]);
  });

  it("a bound leaf used on chain with no UserOperationEvent is unverified (R5: incomplete logs are not proof of theft, nor safe)", async () => {
    const { net, w, a } = await setup();
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    net.landed = net.landed.filter((l) => l.userOpHash !== r.userOpHash.toLowerCase());
    const u = await w.getLeafUsage(a.id);
    expect(u.foreign).toEqual([]);
    expect(u.unverified).toEqual([r.leaf]);
    expect(u.attributed).toBe(false);
    expect(u.alert).toBe("unverified");
  });

  it("a reader without landedUserOps keeps the leaf-only rule and says so", async () => {
    const { net, w, a } = await setup();
    (net as any).landedUserOps = undefined;
    const u = await w.getLeafUsage(a.id);
    expect(u.attributed).toBe(false);
    expect(u.foreign).toEqual([]);
    expect(u.unverified).toEqual(u.signedHere.filter((q) => u.usedOnChain.includes(q)));
    expect(u.warnings.join(" ")).toMatch(/Couldn't verify who used key slot/);
  });

  it("landedByLeaf / landedIsOurs", () => {
    const h1 = "0x" + "11".repeat(32), h2 = "0x" + "22".repeat(32);
    const m = landedByLeaf([{ userOpHash: h1, nonce: nonceForLeaf(0n, 3) }, { userOpHash: h2, nonce: nonceForLeaf(1n, 3) }], 0);
    expect([...(m.get(3) ?? [])]).toEqual(["11".repeat(32)]);
    expect(landedIsOurs(m.get(3), "11".repeat(32))).toBe(true);
    expect(landedIsOurs(m.get(3), "22".repeat(32))).toBe(false);
    expect(landedIsOurs(m.get(3), "conflict")).toBe(false);
    expect(landedIsOurs(undefined, "11".repeat(32))).toBe(false);
    expect(landedIsOurs(new Set(["11".repeat(32), "22".repeat(32)]), "11".repeat(32))).toBe(false);
  });
});

describe("R4-03: RpcChainReader.landedUserOps", () => {
  const acct = "0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a" as Address;
  const senderTopic = "0x" + "0".repeat(24) + acct.slice(2).toLowerCase();
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  const log = (h: string, nonce: bigint, success: boolean, block: bigint, removed = false) => ({
    address: ENTRYPOINT_V07, topics: [USER_OPERATION_EVENT_TOPIC, h, senderTopic, "0x" + "0".repeat(64)],
    data: "0x" + word(nonce) + word(success ? 1n : 0n) + word(1n) + word(1n), blockNumber: "0x" + block.toString(16), removed,
  });

  function rpc(opts: { latest: bigint; logs: any[]; maxSpan?: bigint; hashes?: Record<string, string> }) {
    const calls: { from: bigint; to: bigint }[] = [];
    const fetchFn = async (_u: string, init: { body: string }) => {
      const r = JSON.parse(init.body);
      const ok = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: r.id, result }) });
      if (r.method === "eth_getBlockByNumber") {
        const n = BigInt(r.params[0] === "latest" ? opts.latest : BigInt(r.params[0]));
        return ok({ number: "0x" + n.toString(16), hash: opts.hashes?.[n.toString()] ?? "0x" + word(n + 1n) });
      }
      if (r.method === "eth_getLogs") {
        const f = r.params[0], from = BigInt(f.fromBlock), to = BigInt(f.toBlock);
        calls.push({ from, to });
        expect(f.address).toBe(ENTRYPOINT_V07);
        expect(f.topics[0]).toBe(USER_OPERATION_EVENT_TOPIC);
        expect(f.topics[2]).toBe(senderTopic);
        if (opts.maxSpan && to - from + 1n > opts.maxSpan) return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: r.id, error: { code: -32005, message: "query exceeds max block range" } }) };
        return ok(opts.logs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to));
      }
      throw new Error("unexpected " + r.method);
    };
    return { c: new RpcChainReader("http://rpc.invalid", fetchFn as any), calls };
  }

  it("reads UserOperationEvent logs in block-range chunks and decodes hash, nonce, success", async () => {
    const h1 = "0x" + "aa".repeat(32), h2 = "0x" + "bb".repeat(32);
    const { c, calls } = rpc({ latest: 120_000n, logs: [log(h1, nonceForLeaf(0n, 1), true, 10n), log(h2, nonceForLeaf(0n, 2), false, 110_000n), log("0x" + "cc".repeat(32), 0n, true, 5n, true)] });
    const got = await c.landedUserOps(acct);
    expect(got).toEqual([
      { userOpHash: h1, nonce: nonceForLeaf(0n, 1), success: true, blockNumber: 10n },
      { userOpHash: h2, nonce: nonceForLeaf(0n, 2), success: false, blockNumber: 110_000n },
    ]);
    expect(calls).toEqual([{ from: 0n, to: 49_999n }, { from: 50_000n, to: 99_999n }, { from: 100_000n, to: 120_000n }]);
    // Unchanged head: served from cache, no new log reads.
    await c.landedUserOps(acct);
    expect(calls.length).toBe(3);
  });

  it("halves the range when the endpoint refuses it", async () => {
    const { c, calls } = rpc({ latest: 60_000n, logs: [log("0x" + "aa".repeat(32), nonceForLeaf(0n, 1), true, 59_000n)], maxSpan: 30_000n });
    const got = await c.landedUserOps(acct);
    expect(got.map((g) => g.blockNumber)).toEqual([59_000n]);
    expect(calls[0]).toEqual({ from: 0n, to: 49_999n });
    expect(calls.some((x) => x.to - x.from + 1n <= 30_000n)).toBe(true);
  });

  it("rescans from block 0 when the scanned block was reorged", async () => {
    const hashes: Record<string, string> = {};
    const logs = [log("0x" + "aa".repeat(32), nonceForLeaf(0n, 1), true, 3n)];
    const { c, calls } = rpc({ latest: 10n, logs, hashes });
    await c.landedUserOps(acct);
    expect(calls.length).toBe(1);
    hashes["10"] = "0x" + "ff".repeat(32);
    logs.push(log("0x" + "bb".repeat(32), nonceForLeaf(0n, 2), true, 9n));
    const got = await c.landedUserOps(acct);
    expect(got.length).toBe(2);
    expect(calls[calls.length - 1]).toEqual({ from: 0n, to: 10n });
  });
});
