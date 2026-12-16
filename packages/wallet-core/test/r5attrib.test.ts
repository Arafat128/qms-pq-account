import { describe, expect, it } from "vitest";
import { encodeFunctionData, getAddress, hexToBytes, toHex, type Address, type Hex } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { ACCOUNT_ABI, nonceForLeaf, userOpHash, type UserOperationV07 } from "../src/userop.ts";
import { WALLET_LMS, WALLET_LMOTS, buildTree, lmsSignAt } from "../src/lms.ts";
import { LogScanError, RpcChainReader, USER_OPERATION_EVENT_TOPIC, type BundlerClient } from "../src/chain.ts";
import { attributeLeaves, attributionWarnings } from "../src/attrib.ts";
import { FailoverBundler, type SelfBundler } from "../src/bundlers.ts";
import { BundlerRejection, CoreError } from "../src/errors.ts";
import { ENTRYPOINT_V07, NORMAL_LEAVES } from "../src/constants.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

const H = (b: string) => b.repeat(32);
const leafOf = (op: UserOperationV07) => Number((op.nonce >> 64n) & 0xffffffffn);
const hashOf = (op: UserOperationV07) => userOpHash({ ...op, signature: "0x" }, 19480).toLowerCase() as Hex;
const activeKey = (w: any, id: string) => w.s.data.accounts.find((x: any) => x.id === id).keys.find((k: any) => k.status === "active");

async function setup(extra: Parameters<typeof newWallet>[2] = {}) {
  const net = new FakeNet(), storage = new MemoryStorage();
  const w = newWallet(storage, net, extra);
  await w.createVault(PASS);
  const a = await w.createAccount("Main", { dailyLimitWei: 10n ** 17n });
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  const k = activeKey(w, a.id);
  return { net, storage, w, a, key: { I: k.I as Hex, seed: new Uint8Array(k.seed) } };
}

async function thief(net: FakeNet, key: { I: Hex; seed: Uint8Array; tree?: any }, a: any, q: number, callData: Hex) {
  const I = hexToBytes(key.I);
  const op: UserOperationV07 = {
    sender: a.address, nonce: nonceForLeaf(0n, q), callData, signature: "0x",
    callGasLimit: 60_000n, verificationGasLimit: 320_000n, preVerificationGas: 60_000n, maxFeePerGas: net.maxFee, maxPriorityFeePerGas: net.maxFee,
  };
  key.tree ??= buildTree(I, key.seed, WALLET_LMS, WALLET_LMOTS);
  op.signature = toHex(lmsSignAt(I, key.seed, key.tree, q, hexToBytes(userOpHash(op, 19480)), WALLET_LMS, WALLET_LMOTS, 4));
  return net.send(op);
}

describe("R5: attributeLeaves separates ours, foreign and unverified", () => {
  const ev = (h: string, q: number) => ({ userOpHash: ("0x" + h) as Hex, nonce: nonceForLeaf(0n, q), success: true, blockNumber: 1n });
  it("ours only with exactly our hash; foreign only with complete evidence; everything else unverified", () => {
    const a = attributeLeaves({ epoch: 0, usedOnChain: [0, 1, 2, 3], signed: { 0: H("aa"), 1: H("bb"), 2: H("cc") }, landed: [ev(H("aa"), 0), ev(H("ee"), 1)], leavesUsed: 4 });
    expect(a).toMatchObject({ ours: [0], foreign: [1, 3], unverified: [2], complete: false });
    expect(a.gaps.join(" ")).toMatch(/no transaction log was found for used key slot 2/);
    const w = attributionWarnings(a);
    expect(w[0]).toMatch(/Someone else may hold your key: key slot 1, 3/);
    expect(w[1]).toMatch(/^Couldn't verify who used key slot 2/);
  });
  it("unreadable logs: every bound used leaf is unverified, none foreign, none ours", () => {
    const a = attributeLeaves({ epoch: 0, usedOnChain: [0, 1], signed: { 0: H("aa"), 1: H("bb") }, landed: null, landedError: "rate limited", leavesUsed: 2 });
    expect(a).toMatchObject({ ours: [], foreign: [], unverified: [0, 1], complete: false });
    expect(a.gaps[0]).toMatch(/could not be read \(rate limited\)/);
  });
  it("unreadable local leaf records never produce a key-compromise alert", () => {
    const a = attributeLeaves({ epoch: 0, usedOnChain: [0, 5], signed: null, landed: [ev(H("aa"), 0)] });
    expect(a).toMatchObject({ foreign: [], unverified: [0, 5] });
  });
  it("counter and log consistency checks mark the result incomplete without blaming anyone", () => {
    const a = attributeLeaves({ epoch: 0, usedOnChain: [0], signed: { 0: H("aa") }, landed: [ev(H("aa"), 0), ev(H("ff"), 7)], leavesUsed: 3 });
    expect(a).toMatchObject({ ours: [0], foreign: [], unverified: [], complete: false });
    expect(a.gaps.join(" ")).toMatch(/slot 7 used, but the chain's slot counter does not/);
    expect(a.gaps.join(" ")).toMatch(/counter shows 3 key uses but the scan found 1/);
    expect(attributionWarnings(a)[0]).toMatch(/key-use check was incomplete/);
    const ok = attributeLeaves({ epoch: 0, usedOnChain: [0], signed: { 0: H("aa") }, landed: [ev(H("aa"), 0)], leavesUsed: 1 });
    expect(ok.complete).toBe(true);
    expect(attributionWarnings(ok)).toEqual([]);
  });
});

describe("R5: getLeafUsage fails closed and visible", () => {
  it("a rate-limited log read marks our used leaves unverified (not safe, not a compromise)", async () => {
    const { net, w, a } = await setup();
    net.landedUserOps = async () => { throw new LogScanError("couldn't read the account's transaction logs from block 0: rate limiting", -1n); };
    const u = await w.getLeafUsage(a.id);
    expect(u.foreign).toEqual([]);
    expect(u.unverified).toEqual(u.usedOnChain);
    expect(u.unverified.length).toBeGreaterThan(0);
    expect(u).toMatchObject({ attributed: false, alert: "unverified" });
    expect(u.warnings.join(" ")).toMatch(new RegExp("Couldn't verify who used key slot " + u.unverified.join(", ")));
    expect(u.warnings.join(" ")).toMatch(/rate limiting/);
  });

  it("a thief's op with a different hash is still a key-compromise alert even when other logs are missing", async () => {
    const { net, w, a, key } = await setup();
    const mine = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    const orig = net.send.bind(net);
    let stolen = -1;
    net.send = async (op) => { net.send = orig; stolen = leafOf(op); await thief(net, key, a, stolen, "0x"); return hashOf(op); };
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    net.landed = net.landed.filter((l) => l.userOpHash !== mine.userOpHash.toLowerCase());
    const u = await w.getLeafUsage(a.id);
    expect(u.foreign).toEqual([stolen]);
    expect(u.unverified).toEqual([mine.leaf]);
    expect(u.alert).toBe("key-compromise");
    expect(u.warnings[0]).toMatch(/Someone else may hold your key/);
  });

  it("a complete, consistent scan is attributed with no warnings", async () => {
    const { w, a } = await setup();
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    const u = await w.getLeafUsage(a.id);
    expect(u).toMatchObject({ foreign: [], unverified: [], attributed: true, alert: null, warnings: [], gaps: [] });
  });

  it("an on-chain counter that disagrees with the nonce scan is reported as incomplete", async () => {
    const { net, w, a } = await setup();
    net.accounts.get(getAddress(a.address) as Address)!.leavesUsed += 2;
    const u = await w.getLeafUsage(a.id);
    expect(u.foreign).toEqual([]);
    expect(u.attributed).toBe(false);
    expect(u.alert).toBe("unverified");
    expect(u.gaps.join(" ")).toMatch(/on-chain counter shows/);
  });
});

describe("R5: RpcChainReader log scan retries, shrinks, falls back, and never returns partial logs", () => {
  const acct = "0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a" as Address;
  const senderTopic = "0x" + "0".repeat(24) + acct.slice(2).toLowerCase();
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  const log = (h: string, q: number, block: bigint) => ({
    address: ENTRYPOINT_V07, topics: [USER_OPERATION_EVENT_TOPIC, "0x" + h, senderTopic, "0x" + "0".repeat(64)],
    data: "0x" + word(nonceForLeaf(0n, q)) + word(1n) + word(1n) + word(1n), blockNumber: "0x" + block.toString(16),
  });
  type Behave = (from: bigint, to: bigint, n: number) => "ok" | "429" | "500" | "range" | "outside" | "drop";
  function endpoint(o: { latest: bigint; logs: any[]; chainId?: number; behave?: Behave }) {
    const calls: { from: bigint; to: bigint; r: string }[] = [];
    const fetchFn = async (_u: string, init: { body: string }) => {
      const r = JSON.parse(init.body);
      const ok = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: r.id, result }) });
      if (r.method === "eth_chainId") return ok("0x" + (o.chainId ?? 19480).toString(16));
      if (r.method === "eth_getBlockByNumber") {
        const n = r.params[0] === "latest" ? o.latest : BigInt(r.params[0]);
        return ok({ number: "0x" + n.toString(16), hash: "0x" + word(n + 7n) });
      }
      if (r.method === "eth_getLogs") {
        const from = BigInt(r.params[0].fromBlock), to = BigInt(r.params[0].toBlock);
        const b = o.behave ? o.behave(from, to, calls.length) : "ok";
        calls.push({ from, to, r: b });
        if (b === "429") return { ok: false, status: 429, json: async () => ({}) };
        if (b === "500") return { ok: false, status: 502, json: async () => { throw new SyntaxError("html"); } };
        if (b === "range") return ok(undefined) && { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: r.id, error: { code: -32005, message: "query exceeds max block range" } }) };
        const inRange = o.logs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to);
        if (b === "outside") return ok([...inRange, log(H("99"), 9, to + 5n)]);
        return ok(inRange);
      }
      throw new Error("unexpected " + r.method);
    };
    return { fetchFn, calls };
  }
  const quick = { sleep: async () => {}, deadlineMs: 1, requestTimeoutMs: 1000, baseDelayMs: 1 };
  /** A reader whose main URL and fallbacks go to different fake endpoints. */
  function reader(eps: Record<string, ReturnType<typeof endpoint>>, fallbackUrls: string[] = [], logRetries = 3) {
    const route = async (u: string, init: { body: string }) => eps[u].fetchFn(u, init);
    return new RpcChainReader("http://main.invalid", route as any, undefined, undefined, quick, { fallbackUrls, logRetries, expectedChainId: 19480 });
  }
  const LOGS = [log(H("aa"), 1, 10n), log(H("bb"), 2, 70_000n)];

  it("a transient 5xx on a chunk is retried on a smaller chunk and the scan completes", async () => {
    const main = endpoint({ latest: 120_000n, logs: LOGS, behave: (_f, _t, n) => (n === 1 ? "500" : "ok") });
    const got = await reader({ "http://main.invalid": main }).landedUserOps(acct);
    expect(got.map((g) => g.userOpHash)).toEqual(["0x" + H("aa"), "0x" + H("bb")]);
    expect(main.calls[2].to - main.calls[2].from + 1n).toBe(25_000n);
    const covered = main.calls.filter((c) => c.r === "ok").reduce((s, c) => s + (c.to - c.from + 1n), 0n);
    expect(covered).toBe(120_001n);
  });

  it("a rate-limited main RPC hands the rest of the scan to a fallback on the same chain", async () => {
    const main = endpoint({ latest: 120_000n, logs: LOGS, behave: (f) => (f >= 50_000n ? "429" : "ok") });
    const fb = endpoint({ latest: 120_000n, logs: LOGS });
    const got = await reader({ "http://main.invalid": main, "http://fb.invalid": fb }, ["http://fb.invalid"]).landedUserOps(acct);
    expect(got.map((g) => g.blockNumber)).toEqual([10n, 70_000n]);
    expect(fb.calls[0].from).toBe(50_000n);
    expect(main.calls.filter((c) => c.r === "429").length).toBeGreaterThanOrEqual(3);
  });

  it("a fallback on another chain is never used; with every endpoint failing the scan throws LogScanError (no partial list)", async () => {
    const main = endpoint({ latest: 120_000n, logs: LOGS, behave: (f) => (f >= 50_000n ? "429" : "ok") });
    const wrong = endpoint({ latest: 120_000n, logs: [], chainId: 1 });
    const r = reader({ "http://main.invalid": main, "http://wrong.invalid": wrong }, ["http://wrong.invalid"]);
    const e = await r.landedUserOps(acct).catch((x) => x);
    expect(e).toBeInstanceOf(LogScanError);
    expect(e.scannedTo).toBe(49_999n);
    expect(e.message).toMatch(/couldn't read the account's transaction logs from block 50000/);
    expect(wrong.calls.length).toBe(0);
  });

  it("a reply with a log outside the requested blocks is not trusted", async () => {
    const main = endpoint({ latest: 100n, logs: LOGS, behave: () => "outside" });
    const e = await reader({ "http://main.invalid": main }).landedUserOps(acct).catch((x) => x);
    expect(e).toBeInstanceOf(LogScanError);
    expect(e.message).toMatch(/outside the requested blocks/);
  });

  it("refused ranges still shrink down without counting as failures", async () => {
    const main = endpoint({ latest: 60_000n, logs: LOGS, behave: (f, t) => (t - f + 1n > 2_000n ? "range" : "ok") });
    const got = await reader({ "http://main.invalid": main }, [], 1).landedUserOps(acct);
    expect(got.length).toBe(1);
  });
});

/** A bundler that accepts every op and never includes it (censors), but answers reads honestly. */
class CensorBundler implements BundlerClient {
  got: Hex[] = [];
  readonly net: FakeNet;
  readonly mode: "swallow" | "reject";
  constructor(net: FakeNet, mode: "swallow" | "reject" = "swallow") { this.net = net; this.mode = mode; }
  supportedEntryPoints() { return this.net.supportedEntryPoints(); }
  gasPrice() { return this.net.gasPrice(); }
  estimate(_op: UserOperationV07) { return this.net.estimate(); }
  async send(op: UserOperationV07) {
    this.got.push(hashOf(op));
    if (this.mode === "reject") throw new BundlerRejection("eth_sendUserOperation: AA21 didn't pay prefund", -32500);
    return hashOf(op);
  }
  receipt(h: Hex) { return this.net.receipt(h); }
}

describe("R5: bundler failover and censorship never cost a new leaf", () => {
  it("FailoverBundler: a refusing first bundler hands the same op to the next; only all-refuse is a rejection", async () => {
    const net = new FakeNet();
    const bad = new CensorBundler(net, "reject");
    const fb = new FailoverBundler([bad, new CensorBundler(net, "swallow")]);
    const op = { sender: "0x00000000000000000000000000000000000000aa", nonce: 1n, callData: "0x", signature: "0x", callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n } as UserOperationV07;
    expect(await fb.sendFrom(0, op)).toMatchObject({ index: 1, hash: hashOf(op) });
    await expect(new FailoverBundler([bad, bad]).send(op)).rejects.toBeInstanceOf(BundlerRejection);
  });

  it("censored ordinary send: escalation to bundler 2, same userOpHash, no new leaf", async () => {
    const s = await setup();
    const censor = new CensorBundler(s.net);
    const w = newWallet(s.storage, s.net, { bundlers: [censor, s.net], censorshipBlocks: 3, receiptTimeoutMs: 5_000 });
    await w.unlock(PASS);
    const r = await w.buildAndSend({ accountId: s.a.id, to: RECIPIENT, valueWei: 1n });
    expect(r.status).toBe("included");
    expect(censor.got).toEqual([r.userOpHash]);
    expect(s.net.landed.filter((l) => l.userOpHash === r.userOpHash).length).toBe(1);
    expect(r.warning).toMatch(/handed to bundler 2; no new key slot was used/);
    expect(s.net.reuse).toEqual([]);
    expect(await w.pendingSends(s.a.id)).toEqual([]);
  });

  it("a send that stays pending is resent byte for byte by resendPending (no new signature)", async () => {
    const { net, w, a } = await setup();
    net.dropNext = 1;
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(r.status).toBe("pending");
    const sent: Hex[] = [];
    const orig = net.send.bind(net);
    net.send = async (op) => { sent.push(hashOf(op)); return orig(op); };
    const again = await w.resendPending(a.id);
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ status: "included", userOpHash: r.userOpHash, leaf: r.leaf, rebroadcast: true });
    expect(sent).toEqual([r.userOpHash]);
    expect(await w.resendPending(a.id)).toEqual([]);
    expect(net.reuse).toEqual([]);
  });

  it("resendPending drops an op whose leaf a thief used (it can never land) and signs nothing", async () => {
    const { net, w, a, key } = await setup();
    net.dropNext = 1;
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    await thief(net, key, a, r.leaf, "0x");
    const n = net.sent.length;
    expect(await w.resendPending(a.id)).toEqual([]);
    expect(net.sent.length).toBe(n);
  });

  it("self-bundle: when every bundler swallows the op, it is self-bundled unchanged", async () => {
    const s = await setup();
    const c1 = new CensorBundler(s.net), c2 = new CensorBundler(s.net);
    const self: SelfBundler & { n: number } = { address: "0x000000000000000000000000000000000000beef", n: 0,
      async submit(op) { self.n++; const h = await s.net.send(op); return { txHash: h, blockNumber: s.net.block, success: true }; } };
    const w = newWallet(s.storage, s.net, { bundlers: [c1, c2], selfBundler: self, censorshipBlocks: 2, receiptTimeoutMs: 5_000 });
    await w.unlock(PASS);
    const r = await w.buildAndSend({ accountId: s.a.id, to: RECIPIENT, valueWei: 1n });
    expect(r.status).toBe("included");
    expect(self.n).toBe(1);
    expect(c1.got).toEqual([r.userOpHash]);
    expect(c2.got).toEqual([r.userOpHash]);
    expect(r.warning).toMatch(/self-bundled unchanged/);
    expect(await w.pendingSends(s.a.id)).toEqual([]);
    expect(s.net.reuse).toEqual([]);
  });
});

const FOREIGN = { I: ("0x" + "11".repeat(16)) as Hex, root: ("0x" + "22".repeat(32)) as Hex };
const proposeData = (k: { I: Hex; root: Hex }) => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "proposeKeyRotation", args: [k.I, k.root] });
const cancelData = () => encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "cancelKeyRotation" });

async function pendingTakeover(extra: Parameters<typeof newWallet>[2] = {}) {
  const s = await setup();
  await s.w.planRotation(s.a.id);
  await thief(s.net, s.key, s.a, NORMAL_LEAVES, proposeData(FOREIGN));
  await thief(s.net, s.key, s.a, 1023, cancelData());
  await thief(s.net, s.key, s.a, NORMAL_LEAVES + 1, proposeData(FOREIGN));
  const w = newWallet(s.storage, s.net, extra);
  await w.unlock(PASS);
  return { ...s, w };
}

describe("R5: a stored rotation op every bundler refuses is checked against the chain before any new leaf", () => {
  async function refusedResend(withSelf: boolean, chainSays: { ok: true } | { ok: false; reason: string }) {
    let self: (SelfBundler & { n: number }) | undefined;
    const s0 = await pendingTakeover();
    const { net, a } = s0;
    const realSend = net.send.bind(net);
    net.send = async () => { throw new TypeError("fetch failed"); };
    const first = await s0.w.cancelRotation(a.id);
    expect(first.status).toBe("pending");
    const leaves: number[] = [];
    net.send = async (op) => {
      leaves.push(leafOf(op));
      if (hashOf(op) !== first.userOpHash) return realSend(op);
      throw new BundlerRejection("eth_sendUserOperation: AA23 reverted", -32500);
    };
    (net as any).simulateHandleOps = async () => chainSays;
    if (withSelf) self = { address: "0x000000000000000000000000000000000000beef", n: 0, async submit(op) { self!.n++; const h = await realSend(op); return { txHash: h, blockNumber: net.block, success: true }; } };
    const w = newWallet(s0.storage, net, withSelf ? { selfBundler: self } : {});
    await w.unlock(PASS);
    const out = await w.cancelRotation(a.id).catch((e) => e);
    return { out, first, leaves, self, net, realSend, w, a };
  }

  it("chain would accept it: no new op is signed; the owner is told it is likely censorship", async () => {
    const { out, first, leaves } = await refusedResend(false, { ok: true });
    expect(out).toBeInstanceOf(CoreError);
    expect(out.message).toMatch(/likely censoring it\. No new key slot was used/);
    expect(new Set(leaves)).toEqual(new Set([first.leaf]));
  }, 120_000);

  it("chain would accept it and a self-bundle account is set: the same op is self-bundled and lands", async () => {
    const { out, first, leaves, self, net } = await refusedResend(true, { ok: true });
    expect(out).toMatchObject({ status: "included", userOpHash: first.userOpHash, leaf: first.leaf, rebroadcast: true });
    expect(out.warning).toMatch(/self-bundled unchanged/);
    expect(self!.n).toBe(1);
    expect(new Set(leaves)).toEqual(new Set([first.leaf]));
    expect(net.reuse).toEqual([]);
  }, 120_000);

  it("chain refuses it too: a genuine refusal, so a new cancel is signed as before", async () => {
    const { out, first, leaves } = await refusedResend(false, { ok: false, reason: "AA23 reverted" });
    expect(out.leaf).not.toBe(first.leaf);
    expect(out.warning).toMatch(/the chain refuses it too: AA23 reverted/);
    expect(leaves).toContain(first.leaf);
  }, 120_000);

  it("chain cannot be asked: fail closed, nothing new signed", async () => {
    const s2 = await pendingTakeover();
    s2.net.send = async () => { throw new TypeError("fetch failed"); };
    const first = await s2.w.cancelRotation(s2.a.id);
    const leaves: number[] = [];
    s2.net.send = async (op) => { leaves.push(leafOf(op)); throw new BundlerRejection("AA23 reverted", -32500); };
    (s2.net as any).simulateHandleOps = async () => { throw new CoreError("CHAIN", "rpc down"); };
    const out = await s2.w.cancelRotation(s2.a.id).catch((e) => e);
    expect(out.message).toMatch(/could not be asked.*No new key slot was used/);
    expect(new Set(leaves)).toEqual(new Set([first.leaf]));
  }, 120_000);
});
