// BH-9 W1 regression test. Run from apps/extension: npx vitest run <this file copied into test/>
import { describe, expect, it } from "vitest";
import { boot } from "./harness";
const EP = "0x0000000071727de22e5e9d8baf0edac6f37da032";
const UOE = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
const SWAP_V2 = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
const pad = (a: string) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
const H = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const uoe = (uo: string, sender: string, ok: boolean) => ({ address: EP, topics: [UOE, uo, pad(sender), pad("0x0")], data: "0x" + "0".repeat(64) + (ok ? "1" : "0").padStart(64, "0") + "0".repeat(128) });
function stubFetch(receipts: Record<string, any>, gate?: (hash: string) => Promise<void> | null) {
  (globalThis as any).fetch = async (_u: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    const run = async (c: any) => {
      if (c.method === "eth_getTransactionReceipt") {
        const g = gate?.(String(c.params[0]).toLowerCase()); if (g) await g;
        return { jsonrpc: "2.0", id: c.id, result: receipts[String(c.params[0]).toLowerCase()] ?? null };
      }
      if (c.method === "eth_blockNumber") return { jsonrpc: "2.0", id: c.id, result: "0x10" };
      return { jsonrpc: "2.0", id: c.id, result: null };
    };
    return { ok: true, status: 200, json: async () => (Array.isArray(body) ? await Promise.all(body.map(run)) : await run(body)) };
  };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("BH-9 W1: enrichment must mark a legacy send Failed when its own UserOp reverted", () => {
  it("legacy send without stored status, inner UserOperationEvent success=false, outer receipt 0x1 -> reverted", async () => {
    const h = await boot(); await h.setup();
    const id = h.account().id, acct = h.addr();
    const core: any = h.core();
    await core.putAppData("activity:" + id, JSON.stringify([{ kind: "send", txHash: H(1), userOpHash: H(0xa1), to: "0x00000000000000000000000000000000000000AA", valueWei: "1000000000000000", leaf: 1, at: 1000 }]));
    stubFetch({ [H(1)]: { status: "0x1", logs: [uoe(H(0xa1), acct, false)] } });
    await h.ok({ type: "getActivity" }); await wait(1500);
    const raw = JSON.parse(await core.getAppData("activity:" + id));
    expect(raw[0].status).toBe("reverted");
  }, 60_000);
});
