import { describe, expect, it } from "vitest";
import { encodeFunctionResult } from "viem";
import { RpcChainReader } from "../src/chain.ts";
import { MemoryStorage } from "../src/storage.ts";
import { ENTRYPOINT_ABI } from "../src/userop.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? (e as any).name ?? String(e); } };

async function setup() {
  const net = new FakeNet();
  const w = newWallet(new MemoryStorage(), net, { reconcileOnUnlock: false });
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  return { net, w, a };
}

describe("R5: real insufficient funds and an unreadable balance have different codes", () => {
  it("insufficient funds: INSUFFICIENT_FUNDS, nothing signed", async () => {
    const { net, w, a } = await setup();
    (net as any).accountFunds = async () => ({ balance: 0n, deposit: 0n });
    const before = net.sent.length;
    const e = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }).catch((x) => x);
    expect(e.code).toBe("INSUFFICIENT_FUNDS");
    expect(e.message).toMatch(/insufficient funds/);
    expect(net.sent.length).toBe(before);
  });

  it("a reader that throws a raw network error (TypeError: fetch failed): PREFUND_UNAVAILABLE, nothing signed", async () => {
    const { net, w, a } = await setup();
    (net as any).accountFunds = async () => { throw new TypeError("fetch failed"); };
    const before = net.sent.length, next = (await w.getLeafStatus(a.id)).used;
    const e = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }).catch((x) => x);
    expect(e.code).toBe("PREFUND_UNAVAILABLE");
    expect(e.message).toMatch(/balance unavailable: .*fetch failed/);
    expect((await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).prefund).toMatchObject({ ok: false, code: "PREFUND_UNAVAILABLE" });
    net.accounts.get(a.address)!.pending = { I: ("0x" + "77".repeat(16)) as any, root: ("0x" + "66".repeat(32)) as any, executeAfter: net.now + 3600 };
    expect(await code(w.cancelRotation(a.id))).toBe("PREFUND_UNAVAILABLE");
    expect(net.sent.length).toBe(before);
    expect((await w.getLeafStatus(a.id)).used).toBe(next);
  });

  it("a reader whose RPC error is a CHAIN error is also PREFUND_UNAVAILABLE", async () => {
    const { net, w, a } = await setup();
    const { CoreError } = await import("../src/errors.ts");
    (net as any).accountFunds = async () => { throw new CoreError("CHAIN", "eth_getBalance: HTTP 503"); };
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("PREFUND_UNAVAILABLE");
  });

  describe("RpcChainReader.accountFunds wraps transport failures", () => {
    const reply = (r: any, result: unknown) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: r.id, result }) });
    it("fetch rejects (offline)", async () => {
      const rd = new RpcChainReader("http://rpc.invalid", (async () => { throw new TypeError("fetch failed"); }) as any);
      const e = await rd.accountFunds(RECIPIENT).catch((x) => x);
      expect(e.code).toBe("PREFUND_UNAVAILABLE");
      expect(e.message).toMatch(/balance unavailable/);
    });
    it("HTTP 503 with an HTML page", async () => {
      const rd = new RpcChainReader("http://rpc.invalid", (async () => ({ ok: false, status: 503, json: async () => { throw new SyntaxError("not json"); } })) as any);
      expect(await code(rd.accountFunds(RECIPIENT))).toBe("PREFUND_UNAVAILABLE");
    });
    it("malformed balance", async () => {
      const rd = new RpcChainReader("http://rpc.invalid", (async (_u: string, init: { body: string }) => reply(JSON.parse(init.body), "not-a-number")) as any);
      expect(await code(rd.accountFunds(RECIPIENT))).toBe("PREFUND_UNAVAILABLE");
    });
    it("a good reply still returns balance and deposit", async () => {
      const rd = new RpcChainReader("http://rpc.invalid", (async (_u: string, init: { body: string }) => {
        const r = JSON.parse(init.body);
        return reply(r, r.method === "eth_getBalance" ? "0x64" : encodeFunctionResult({ abi: ENTRYPOINT_ABI, functionName: "balanceOf", result: 7n }));
      }) as any);
      expect(await rd.accountFunds(RECIPIENT)).toEqual({ balance: 100n, deposit: 7n });
    });
  });
});
