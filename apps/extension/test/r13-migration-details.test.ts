import { afterEach, describe, expect, it } from "vitest";
import { boot, PASS, RECIPIENT } from "./harness";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dl = () => import("../src/background/deadlines.ts");
const T = 60_000;
function deferred(h: any): any[] { return (h.local.m.get("ext:deferredActivity") as any[]) ?? []; }
async function until(fn: () => Promise<boolean> | boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await sleep(50); }
}
function gate() { let release!: () => void; const p = new Promise<void>(r => { release = r; }); return { p, release }; }
const short = async (ms = 1500) => (await dl()).setDeadlinesForTest({ exclusiveOpMs: ms });
const reset = async () => (await dl()).resetDeadlinesForTest();
const compact = (list: any[]) => list.map(a => [a.kind, a.method ?? "", a.status, a.leaf, a.to, a.valueWei]);
const act = async (h: any) => compact(await h.ok<any[]>({ type: "getActivity" }));
const log = (name: string, v: any) => console.log(name, JSON.stringify(v, (_, x) => typeof x === "bigint" ? x.toString() : x));

async function unusedDelayResult(h: any, method: string, g: ReturnType<typeof gate>, entered: ReturnType<typeof gate>) {
  const c = h.core();
  const orig = c[method].bind(c);
  c[method] = async (...args: any[]) => {
    try { const r = await orig(...args); entered.release(); await g.p; return r; }
    catch (e) { entered.release(); await g.p; throw e; }
  };
  return () => { c[method] = orig; };
}

async function prepareRotation(h: any) {
  await h.core().planRotation(h.account().id);
  await h.ok({ type: "exportBackup" }); await h.ok({ type: "confirmBackup" });
}
async function migrationWallet() {
  const h: any = await boot(); await h.setup();
  const c = h.core();
  const a = await c.createAccount("Old", { factoryVersion: "2.2", dailyLimitWei: 10n ** 19n });
  await c.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  h.net.setBalance(a.address, 10n ** 18n);
  await h.ok({ type: "switchAccount", id: a.id });
  await c.createAccount("Other", { factoryVersion: "2.4" });
  await h.ok({ type: "startMigration", confirm: true });
  const plan = await c.planMigration(a.id);
  h.net.setBalance(plan.toAddress, 0n);
  return { h, a, plan };
}

describe("migration activity details", () => {
  afterEach(reset);
  it("records the destination, amount and signing account", async () => {
    const { h, a, plan } = await migrationWallet();
    const seed = (await h.core().planMigration(a.id)).assets.find((x: any) => x.id === "seed");
    expect(BigInt(seed.amountWei)).toBeGreaterThan(0n);
    const r1 = await h.call({ type: "migrateStep", assetId: "seed", confirm: true });
    expect(r1.ok, r1.error).toBe(true);
    const first = (await h.ok<any[]>({ type: "getActivity" })).filter(x => x.method === "Move to v2.4");
    expect(first).toHaveLength(1);
    expect(first[0].to.toLowerCase()).toBe(plan.toAddress.toLowerCase());
    expect(first[0].valueWei).toBe(seed.amountWei);

    const r2 = await h.call({ type: "migrateStep", assetId: "deploy", confirm: true });
    expect(r2.ok, r2.error).toBe(true);
    await h.ok({ type: "switchAccount", id: plan.toId });
    const dest = (await h.ok<any[]>({ type: "getActivity" })).filter(x => x.method === "Move to v2.4");
    expect(dest).toHaveLength(1);
    expect(dest[0].leaf).toBe(0);
  }, T);
});
