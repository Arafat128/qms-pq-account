import { describe, expect, it } from "vitest";
import { type Address, type Hex } from "viem";
import { RpcBundlerClient } from "../src/chain.ts";
import { BundlerRejection, BundlerUncertain, CoreError } from "../src/errors.ts";
import { MemoryStorage, STORAGE_KEYS } from "../src/storage.ts";
import { type UserOperationV07 } from "../src/userop.ts";
import { pendingLedgerName } from "../src/wallet.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };
const OP: UserOperationV07 = { sender: RECIPIENT, nonce: 0n, callData: "0x", callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, signature: "0x" };
type Reply = { ok: boolean; status: number; json(): Promise<unknown> };
const html = (status: number): Reply => ({ ok: false, status, json: async () => { throw new SyntaxError("Unexpected token '<', \"<html><bod\"... is not valid JSON"); } });
const json = (status: number, body: unknown): Reply => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const rpcErr = (status: number, c: number, message: string) => json(status, { jsonrpc: "2.0", id: 1, error: { code: c, message } });
const sendError = (reply: Reply, method = "send") => {
  const b = new RpcBundlerClient("http://bundler.invalid", (async () => reply) as any, undefined, { requestTimeoutMs: 1000, deadlineMs: 1000 });
  return (method === "send" ? b.send(OP) : b.gasPrice()).then(() => null, (e) => e as Error);
};

const UNCERTAIN: [string, Reply][] = [
  ["HTML 502", html(502)], ["HTML 503", html(503)], ["HTML 504", html(504)],
  ["JSON HTTP 504 without an error", json(504, { message: "upstream request timeout" })],
  ["JSON HTTP 502 carrying an AA reason", rpcErr(502, -32500, "AA21 didn't pay prefund")],
  ["HTTP 200 -32603 Internal error", rpcErr(200, -32603, "Internal error")],
  ["HTTP 200 -32000 upstream request timeout", rpcErr(200, -32000, "upstream request timeout")],
  ["HTTP 200 without a result", json(200, { jsonrpc: "2.0", id: 1 })],
];
const REJECTED: [string, Reply][] = [
  ["HTTP 200 -32500 AA21", rpcErr(200, -32500, "AA21 didn't pay prefund")],
  ["HTTP 200 -32602 invalid fields", rpcErr(200, -32602, "preVerificationGas is not enough")],
  ["HTTP 200 -32000 with an AA23 reason", rpcErr(200, -32000, "UserOperation reverted during simulation with reason: AA23 reverted")],
];

describe("R4-06: RpcBundlerClient only reports an HTTP 200 ERC-4337 rejection as definite", () => {
  for (const [name, reply] of UNCERTAIN) {
    it(name + ": a CoreError (not a rejection) that says the op may still land", async () => {
      const e = await sendError(reply);
      expect(e).toBeInstanceOf(CoreError);
      expect(e).not.toBeInstanceOf(BundlerRejection);
      expect(e).toBeInstanceOf(BundlerUncertain);
      expect(e!.message).toMatch(/may still land/);
    });
  }
  for (const [name, reply] of REJECTED) {
    it(name + ": a BundlerRejection", async () => {
      const e = await sendError(reply);
      expect(e).toBeInstanceOf(BundlerRejection);
      expect((e as CoreError).code).toBe("BUNDLER");
    });
  }
  it("other methods: an HTML page is a CoreError that says nothing was signed", async () => {
    const e = await sendError(html(502), "gasPrice");
    expect(e).toBeInstanceOf(CoreError);
    expect(e!.message).toMatch(/nothing was signed/);
  });
});

async function setup(storage = new MemoryStorage(), net = new FakeNet()) {
  const w = newWallet(storage, net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  return { storage, net, w, a };
}
/** Funds for one and a half sends of 1 wei. */
async function tight(net: FakeNet, w: any, a: any) {
  const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  (net as any).accountFunds = async () => ({ balance: ((q.maxCostWei + 1n) * 3n) / 2n, deposit: 0n });
}

describe("R4-06 through WalletCore: gateway errors after signing never invite a paid retry", () => {
  for (const [name, reply] of [...UNCERTAIN, ["a different userOpHash", null] as const]) {
    it(name + ": delivered then failed returns the receipt; not delivered returns pending with a may-still-land warning and keeps the charge", async () => {
      const { net, w, a } = await setup();
      const realSend = net.send.bind(net);
      const err = reply ? await sendError(reply) : null;
      net.send = async (op) => { await realSend(op); if (err) throw err; return ("0x" + "ee".repeat(32)) as Hex; };
      expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("included");
      await tight(net, w, a);
      net.dropNext = 1;
      const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
      expect(r.status).toBe("pending");
      expect(r.warning).toMatch(/may still land/);
      const before = net.sent.length;
      expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("INSUFFICIENT_FUNDS");
      expect(net.sent.length).toBe(before);
    });
  }
  it("another BundlerClient: an error with an AAxx reason is a rejection (no charge) once the chain refuses too; one without is pending", async () => {
    const { net, w, a } = await setup();
    net.send = async () => { throw new CoreError("BUNDLER", "AA25 invalid account nonce"); };
    (net as any).simulateHandleOps = async () => ({ ok: false, reason: "AA25 invalid account nonce" });
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("BUNDLER");
    expect(await w.pendingSends(a.id)).toEqual([]);
    delete (net as any).simulateHandleOps;
    net.send = async () => { throw new Error("socket hang up"); };
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("pending");
    expect(await w.pendingSends(a.id)).toHaveLength(1);
  });

  it("a definite rejection is rethrown and holds no charge", async () => {
    const { net, w, a } = await setup();
    const err = await sendError(REJECTED[0][1]);
    net.send = async () => { throw err; };
    (net as any).simulateHandleOps = async () => ({ ok: false, reason: "AA23 reverted" });
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("BUNDLER");
    expect(await w.pendingSends(a.id)).toEqual([]);
  });

  it("R5 review (HIGH-2): a rejection the chain does not confirm keeps the op pending and its charge held", async () => {
    const { net, w, a } = await setup();
    const err = await sendError(REJECTED[0][1]);
    net.send = async () => { throw err; };
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(r.status).toBe("pending");
    expect(r.warning).toMatch(/Do not send it again/);
    expect(await w.pendingSends(a.id)).toHaveLength(1);
    (net as any).simulateHandleOps = async () => ({ ok: false, reason: "max fee per gas less than block base fee" });
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("pending");
    expect(await w.pendingSends(a.id)).toHaveLength(2);
  });
});

describe("R4-07: pending charges are persisted through the StorageAdapter", () => {
  it("a relaunched wallet on the same storage still refuses the over-budget second send (A4-N3 / NEW-C4 PoC port)", async () => {
    const { storage, net, w, a } = await setup();
    await tight(net, w, a);
    net.dropNext = 1;
    const first = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(first.status).toBe("pending");
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    const before = net.sent.length, next = (await w2.getLeafStatus(a.id)).used;
    const e = await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }).catch((x) => x);
    expect(e.code).toBe("INSUFFICIENT_FUNDS");
    expect(e.message).toMatch(/still pending/);
    expect(net.sent.length).toBe(before);
    expect((await w2.getLeafStatus(a.id)).used).toBe(next);
    expect((await w2.pendingSends(a.id)).map((p) => p.userOpHash)).toEqual([first.userOpHash]);
    net.markUsed(a.address, 0n, first.leaf);
    expect((await w2.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("included");
    expect(storage.data.has(STORAGE_KEYS.app(pendingLedgerName(a.address)))).toBe(false);
  });

  it("the charge is written before the op is sent, sealed (no plaintext hash), and removed once the receipt is seen", async () => {
    const { storage, net, w, a } = await setup();
    const key = STORAGE_KEYS.app(pendingLedgerName(a.address));
    expect(key).toBe("qms-pq/app/_pending:" + a.address.slice(2).toLowerCase());
    const realSend = net.send.bind(net);
    let seen: string | undefined;
    net.send = async (op) => { seen = storage.data.get(key); return realSend(op); };
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(r.status).toBe("included");
    expect(seen).toBeTypeOf("string");
    expect(seen).not.toContain(r.userOpHash.slice(2));
    expect(storage.data.has(key)).toBe(false);
  });

  it("an older key epoch is dropped: the chain trusts a newer key, so the op cannot land", async () => {
    const { net, w, a } = await setup();
    await tight(net, w, a);
    net.dropNext = 1;
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("pending");
    expect(await w.pendingSends(a.id)).toHaveLength(1);
    const st = net.accounts.get(a.address as Address)!;
    (st as any).epoch = 1n;
    expect(await w.pendingSends(a.id)).toEqual([]);
  });

  it("a tampered ledger fails closed with CORRUPTED before signing; releasePendingSends keeps it (it cannot prove anything)", async () => {
    const { storage, net, w, a } = await setup();
    await tight(net, w, a);
    net.dropNext = 1;
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    const key = STORAGE_KEYS.app(pendingLedgerName(a.address));
    storage.data.set(key, storage.data.get(key)!.replace(/"ct":"(.)/, (_m, c) => '"ct":"' + (c === "A" ? "B" : "A")));
    const before = net.sent.length;
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("CORRUPTED");
    expect(net.sent.length).toBe(before);
    expect(await code(w.releasePendingSends(a.id))).toBe("CORRUPTED");
    expect(storage.data.has(key)).toBe(true);
  });

  it("releasePendingSends drops only the named sends; app data names starting with _ are reserved", async () => {
    const { net, w, a } = await setup();
    await tight(net, w, a);
    net.dropNext = 1;
    const p = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(await w.releasePendingSends(a.id, [("0x" + "00".repeat(32)) as Hex])).toBe(0);
    expect(await code(w.releasePendingSends(a.id, [p.userOpHash]))).toBe("PENDING_MAY_LAND");
    expect(await w.pendingSends(a.id)).toHaveLength(1);
    net.markUsed(a.address, 0n, p.leaf);
    expect(await w.releasePendingSends(a.id, [p.userOpHash])).toBe(1);
    expect(await w.pendingSends(a.id)).toEqual([]);
    expect(await code(w.putAppData(pendingLedgerName(a.address), "{}"))).toBe("INVALID_INPUT");
    expect(await code(w.getAppData(pendingLedgerName(a.address)))).toBe("INVALID_INPUT");
  });
});

describe("Info I-1: estimate() runs the send's prefund check", () => {
  it("reports ok with the funds, then not ok (INSUFFICIENT_FUNDS) while an earlier send is pending, matching what send does", async () => {
    const { net, w, a } = await setup();
    const req = { accountId: a.id, to: RECIPIENT, valueWei: 1n };
    const q = await w.estimate(req);
    expect(q.prefund).toMatchObject({ ok: true, pendingPrefundWei: 0n, pendingValueWei: 0n, neededFromBalanceWei: q.maxCostWei + 1n });
    await tight(net, w, a);
    net.dropNext = 1;
    await w.buildAndSend(req);
    const q2 = await w.estimate(req);
    expect(q2.prefund).toMatchObject({ ok: false, code: "INSUFFICIENT_FUNDS" });
    expect(await code(w.buildAndSend(req))).toBe("INSUFFICIENT_FUNDS");
  });
  it("reports PREFUND_UNAVAILABLE when the reader has no accountFunds", async () => {
    const { net, w, a } = await setup();
    (net as any).accountFunds = undefined;
    expect((await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).prefund).toMatchObject({ ok: false, code: "PREFUND_UNAVAILABLE" });
  });
});
