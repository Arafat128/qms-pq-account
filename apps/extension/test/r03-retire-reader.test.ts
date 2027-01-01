// R-03: the extension's chain reader always exposes crossCheckedAccountState. With the default single RPC that call
// returns one answer. The retired key's secret must still be erased after the single-RPC wait.
import { describe, expect, it } from "vitest";
import { WalletCore } from "@qms-pq/wallet-core";
import { FakeNet } from "../../../packages/wallet-core/test/helpers/fakenet.ts";
import { MemoryStorage } from "../../../packages/wallet-core/src/storage.ts";
import { SettingsChainReader, coreStorage } from "../src/core/index.ts";

const PASS = "orbit-Lantern-47-quiet-Harbor-x9";
const PASS2 = "violet Tundra 93 brisk Canyon!";
const RECIPIENT = "0x00000000000000000000000000000000000000aa";

describe("R-03: extension reader erases a retired key with one RPC", () => {
  it("erases the old secret after the single-RPC wait when the reader returns one cross-check answer", async () => {
    const net = new FakeNet();
    const storage = new MemoryStorage();
    // Same wrapper the extension uses. The inner reader answers as RpcChainReader does with no fallback: checked 1.
    const inner = Object.assign(net, {
      crossCheckedAccountState: async (addr: string) => ({ states: [await net.accountState(addr as `0x${string}`)], disagreements: [], checked: 1 }),
    });
    const chain = new SettingsChainReader(() => inner as never);
    const w = new WalletCore({ storage: coreStorage({ get: (k) => storage.get(k), set: (k, v) => storage.set(k, String(v)), remove: (k) => storage.remove(k) }), chain, bundler: net, chainId: 19480, receiptPollMs: 1, receiptTimeoutMs: 50, restoreSkipSpan: 0, resyncJitterSpan: 0 } as never);
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    for (let i = 0; i < 3; i++) await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1000n });
    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    await w.executeRotation(a.id);
    net.now += 172800;
    expect((await w.executeRotation(a.id)).phase).toBe("finalized");
    const key0 = () => (w as unknown as { s: { data: { accounts: { keys: { epoch: number; seed: Uint8Array | null; status: string }[] }[] } } }).s.data.accounts[0]!.keys.find((k) => k.epoch === 0)!;
    expect(key0().seed).not.toBeNull();
    net.now += 301;
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1000n });
    expect(key0().seed).toBeNull();
  }, 120_000);
});
