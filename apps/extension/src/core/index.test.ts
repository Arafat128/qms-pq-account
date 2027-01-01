import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BundlerUncertain, FailoverBundler, PQ_ACCOUNT_V24_FACTORY, predictAccountAddress } from "@qms-pq/wallet-core";
import { CORE_KIND, SettingsChainReader, SettingsFailoverBundler, WalletCore, coreStorage, createWalletCore, urlList } from "./index";
import type { StorageAdapter } from "./types";

const memory = (): StorageAdapter & { map: Map<string, unknown> } => {
  const map = new Map<string, unknown>();
  return { map, async get<T>(k: string) { return map.get(k) as T | undefined; }, async set(k: string, v: unknown) { map.set(k, v); }, async remove(k: string) { map.delete(k); } };
};
// Offline: the factory cross-check fails to connect, which the core tolerates; the address is computed locally.
const OFFLINE = { chainId: 19480, rpcUrl: "http://127.0.0.1:9", bundlerUrl: "http://127.0.0.1:9" };
// createAccount(bytes16 I, bytes32 root, uint128 dailyLimit, uint256 salt): selector + four static words.
const decodeCreate = (data: string) => {
  const w = (i: number) => data.slice(10 + 64 * i, 74 + 64 * i);
  expect(data.length).toBe(10 + 64 * 4);
  return { I: `0x${w(0).slice(0, 32)}` as const, root: `0x${w(1)}` as const, limit: BigInt(`0x${w(2)}`), salt: BigInt(`0x${w(3)}`) };
};
const pass = () => "Qm-" + Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(36)).join("") + "-Zx9!";

describe("QMS-03: the extension runs the real wallet core", () => {
  it("createWalletCore returns the real WalletCore", () => {
    expect(CORE_KIND).toBe("real");
    expect(createWalletCore({ storage: memory(), network: () => OFFLINE })).toBeInstanceOf(WalletCore);
  });

  it("getAddress equals the factory-predicted CREATE2 address of the account's own key and limit", async () => {
    const core = createWalletCore({ storage: memory(), network: () => OFFLINE });
    await core.createVault(pass());
    const a = await core.createAccount("Main", { dailyLimitWei: 123_000_000_000_000_000n });
    const call = core.deploymentCall(a.id);
    expect(PQ_ACCOUNT_V24_FACTORY).toBeTruthy();
    expect(call.to.toLowerCase()).toBe(PQ_ACCOUNT_V24_FACTORY!.toLowerCase());
    const { I, root, limit, salt } = decodeCreate(call.data);
    expect(limit).toBe(123_000_000_000_000_000n);
    expect(core.getAddress(a.id)).toBe(predictAccountAddress(I, root, limit, salt, PQ_ACCOUNT_V24_FACTORY!));
    expect(core.getAddress(a.id)).toBe(call.address);
    core.lock();
  }, 60_000);

  it("stores only strings for the core and reads anything else as missing", async () => {
    const m = memory();
    const s = coreStorage(m);
    await s.set("k", "v");
    expect(await s.get("k")).toBe("v");
    m.map.set("x", { not: "a string" });
    expect(await s.get("x")).toBeNull();
  });

  it("forwards accountFunds to the core chain reader so the prefund check runs", async () => {
    const seen: string[] = [];
    const fake = { accountFunds: async (a: string) => { seen.push(a); return { balance: 7n, deposit: 3n }; } };
    const r = new SettingsChainReader(() => fake as never);
    expect(typeof r.accountFunds).toBe("function");
    expect(await r.accountFunds("0xabc" as never)).toEqual({ balance: 7n, deposit: 3n });
    expect(seen).toEqual(["0xabc"]);
  });

  it("R5: forwards the log, block and simulation reads, so the core can attribute leaves and detect censorship", async () => {
    const calls: string[] = [];
    const fake = {
      landedUserOps: async (a: string) => { calls.push("logs:" + a); return [{ userOpHash: "0x01", nonce: 1n, success: true, blockNumber: 2n }]; },
      blockNumber: async () => { calls.push("block"); return 9n; },
      userOpsLandedSince: async (b: bigint) => { calls.push("since:" + b); return 3; },
      simulateHandleOps: async () => { calls.push("sim"); return { ok: true as const }; },
    };
    const r = new SettingsChainReader(() => fake as never);
    expect((await r.landedUserOps("0xabc" as never)).length).toBe(1);
    expect(await r.blockNumber()).toBe(9n);
    expect(await r.userOpsLandedSince(5n)).toBe(3);
    expect(await r.simulateHandleOps({} as never)).toEqual({ ok: true });
    expect(calls).toEqual(["logs:0xabc", "block", "since:5", "sim"]);
    // A reader without them fails the read (the core then reports unverified), it never answers "nothing landed".
    await expect(new SettingsChainReader(() => ({}) as never).landedUserOps("0xabc" as never)).rejects.toThrow(/landedUserOps/);
  });

  it("R5: the settings bundlers are one FailoverBundler that follows settings and hands the same op to the next bundler", async () => {
    const sent: string[] = [];
    const client = (name: string, fail: boolean) => ({
      supportedEntryPoints: async () => [], gasPrice: async () => ({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }), estimate: async () => ({}) as never, receipt: async () => null,
      send: async () => { sent.push(name); if (fail) throw new BundlerUncertain("timeout"); return ("0x" + name) as never; },
    });
    let list = [client("a", true)];
    const b = new SettingsFailoverBundler(() => list);
    expect(b).toBeInstanceOf(FailoverBundler);
    expect(b.size).toBe(1);
    list = [client("a", true), client("b", false)];
    expect(b.size).toBe(2);
    expect(await b.sendFrom(0, {} as never)).toEqual({ hash: "0xb", index: 1 });
    expect(sent).toEqual(["a", "b"]);
    expect(urlList("https://x", ["https://y", "https://x", "https://y"])).toEqual(["https://x", "https://y"]);
  });

  it("R5: createWalletCore gives the core a FailoverBundler with the extra bundlers from settings", () => {
    const net = { ...OFFLINE, bundlerUrls: ["https://b2.example", "https://b3.example"], rpcFallbackUrls: ["https://r2.example"] };
    const core = createWalletCore({ storage: memory(), network: () => net }) as unknown as { bundler: FailoverBundler };
    expect(core.bundler).toBeInstanceOf(FailoverBundler);
    expect(core.bundler.size).toBe(3);
  });

  it("no source file references a mock core", () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
    const hits = walk(join(__dirname, "..")).filter((f) => !f.endsWith("index.test.ts") && /MockWalletCore|mockCore/.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  });
});
