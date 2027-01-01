import http from "node:http";
import { expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { RpcBundlerClient } from "../src/chain.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";
import { createProxyServer } from "../../../bundler/public/proxy.mjs";
// @ts-ignore local Alto helper is plain JS
import { altoPvg } from "./helpers/alto-pvg.mjs";

const N = 4;
const cases: [string, string][] = [
  ["propose", "auto"], ["cancel", "auto"],
  ["propose", "pvg"], ["cancel", "pvg"],
  ["propose", "generic"], ["cancel", "generic"],
  ["propose", "version"], ["cancel", "version"],
  ["send", "auto"], ["send", "generic"],
  ["propose", "generic-chain-ok"], ["cancel", "generic-chain-ok"],
  ["propose", "generic-chain-refuses"], ["cancel", "generic-chain-refuses"],
];

const noSimulation = new Set(["auto", "generic", "generic-chain-refuses"]);

for (const [kind, mode] of cases) {
  it(kind + " / " + mode, async () => {
    const sent: number[] = [];
    const replies: string[] = [];
    const up = http.createServer((req, res) => {
      let b = "";
      req.on("data", (c) => { b += c; });
      req.on("end", () => {
        const j = JSON.parse(b);
        const op = j.params[0];
        let error: { code: number; message: string } | null = null;
        try {
          const calc = altoPvg(op);
          if (BigInt(op.preVerificationGas) < calc.plain) error = { code: -32500, message: "preVerificationGas is not enough, required: " + calc.plain + ", got: " + BigInt(op.preVerificationGas) };
        } catch (e) { error = { code: -32603, message: String(e) }; }
        if (mode === "pvg") error = { code: -32500, message: "preVerificationGas is not enough, required: 999999, got: " + BigInt(op.preVerificationGas) };
        if (mode.startsWith("generic")) error = { code: -32500, message: "AA23 account not deployed" };
        if (mode === "version") error = { code: -32600, message: "unsupported API version" };
        if (!error) error = { code: -32500, message: "AA23 account not deployed" };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, error }));
      });
    });
    await new Promise<void>((r) => up.listen(0, "127.0.0.1", r));
    const proxy = createProxyServer({ upstreamHost: "127.0.0.1", upstreamPort: (up.address() as { port: number }).port, sendRateLimit: 1000 });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    try {
      const rpc = new RpcBundlerClient("http://127.0.0.1:" + (proxy.address() as { port: number }).port + "/");
      const net = new FakeNet() as FakeNet & { simulateHandleOps?: () => Promise<{ ok: boolean; reason?: string }> };
      const storage = new MemoryStorage();
      let via = false;
      const bundler = {
        gasPrice: () => net.gasPrice(),
        estimate: async (op: unknown) => {
          if (via && kind === "send") return net.estimate(op as never);
          if (via && kind === "propose") throw new Error("RotationNotRecorded");
          return net.estimate(op as never);
        },
        receipt: (h: never) => net.receipt(h),
        send: async (op: { nonce: bigint }) => {
          if (!via) return net.send(op as never);
          sent.push(Number((op.nonce >> 64n) & 0xffffffffn));
          try { return await rpc.send(op as never); }
          catch (e: unknown) {
            const err = e as { code?: string; message?: string };
            replies.push(String(err.code) + ": " + String(err.message));
            throw e;
          }
        },
      };
      let w: ReturnType<typeof newWallet> = newWallet(storage, net, { bundler, reconcileOnUnlock: false } as never);
      await w.createVault(PASS);
      const a = await w.createAccount("Main", { dailyLimitWei: 10n ** 17n });
      await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
      const root = (w as unknown as { s: { data: { accounts: { keys: { status: string; root: string }[] }[] } } }).s.data.accounts[0]!.keys.find((k) => k.status === "active")!.root.slice(2);
      if (kind !== "send") { await w.planRotation(a.id); await w.exportBackup(PASS2); }
      if (kind === "cancel") {
        const acct = [...net.accounts.values()][0] as { pending?: unknown };
        acct.pending = { I: "0x" + "11".repeat(16), root: "0x" + "22".repeat(32), executeAfter: net.now + 3600 };
      }
      if (mode === "generic-chain-ok") net.simulateHandleOps = async () => ({ ok: true });
      if (mode === "generic-chain-refuses") net.simulateHandleOps = async () => ({ ok: false, reason: "AA23 account not deployed" });
      const bound = async () => Object.keys(((await (w as unknown as { s: { leaves: { load: (r: string) => Promise<{ state?: { signed?: Record<string, string> } }> } } }).s.leaves.load(root))).state?.signed ?? {}).map(Number);
      const before = await bound();
      via = true;
      const perAction: number[] = [];
      let seen = before;
      for (let i = 0; i < N; i++) {
        if (i === 2) {
          w.lock();
          w = newWallet(storage, net, { bundler, reconcileOnUnlock: false } as never);
          await w.unlock(PASS);
        }
        try {
          if (kind === "propose") await w.executeRotation(a.id);
          else if (kind === "cancel") await w.cancelRotation(a.id);
          else if (i === 0) await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 2n });
          else await w.resendPending(a.id);
        } catch { /* refusals are asserted from leaf bindings and replies */ }
        const now = await bound();
        perAction.push(now.filter((x) => !seen.includes(x)).length);
        seen = now;
      }
      w = newWallet(storage, net, { bundler, reconcileOnUnlock: false } as never);
      await w.unlock(PASS);
      try { await w.resendPending(a.id); } catch { /* resend must not sign */ }
      const after = await bound();
      const consumed = after.filter((x) => !before.includes(x));
      const resendBound = after.filter((x) => !seen.includes(x)).length;
      expect(resendBound).toBe(0);
      if (mode === "auto") {
        expect(replies.some((r) => r.includes("AA23") && r.includes("account not deployed"))).toBe(true);
        expect(replies.some((r) => r.includes("AA20"))).toBe(false);
      }
      if (kind !== "send" && noSimulation.has(mode)) {
        // Each manual attempt must actually sign one leaf; signing nothing must not pass.
        expect(perAction).toEqual([1, 1, 1, 1]);
        for (const n of perAction) expect(n).toBeLessThanOrEqual(1);
        expect(consumed.length).toBe(perAction.reduce((s, n) => s + n, 0));
      } else if (mode === "generic-chain-ok") {
        expect(consumed.length).toBe(1);
      } else {
        expect(consumed.length).toBeLessThanOrEqual(1);
      }
    } finally {
      proxy.closeAllConnections();
      up.closeAllConnections();
      proxy.close();
      up.close();
    }
  }, 120000);
}
