import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PQ_ACCOUNT_FACTORY, predictAccountAddress } from "@qms-pq/wallet-core";
import { CORE_KIND, SettingsChainReader, WalletCore, coreStorage, createWalletCore } from "./index";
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
    expect(call.to.toLowerCase()).toBe(PQ_ACCOUNT_FACTORY.toLowerCase());
    const { I, root, limit, salt } = decodeCreate(call.data);
    expect(limit).toBe(123_000_000_000_000_000n);
    expect(core.getAddress(a.id)).toBe(predictAccountAddress(I, root, limit, salt));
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

  it("no source file references a mock core", () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
    const hits = walk(join(__dirname, "..")).filter((f) => !f.endsWith("index.test.ts") && /MockWalletCore|mockCore/.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  });
});
