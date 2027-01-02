import { afterEach, describe, expect, it } from "vitest";
import { boot, PASS } from "./harness";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("R13-01 timed-out send that later lands", () => {
  afterEach(async () => {
    const d = await import("../src/background/deadlines.ts");
    d.resetDeadlinesForTest();
  });

  it("records the landed send in Activity after the caller already got TIMEOUT", async () => {
    const h: any = await boot();
    await h.setup();
    const root = h.account().keys.find((k: any) => k.epoch === 0).root as string;
    const deadlines = await import("../src/background/deadlines.ts");
    deadlines.setDeadlinesForTest({ exclusiveOpMs: 300 });
    let release!: () => void;
    h.net.hangSend = new Promise<void>((r: () => void) => { release = r; });
    const res = await h.send();
    expect(res.ok).toBe(false);
    expect(res.code).toBe("TIMEOUT");
    expect(res.error).toMatch(/may still land/i);
    expect(res.error).toMatch(/check Activity before retrying/i);
    expect(h.storedSigned(root)).toContain(1);
    release();
    h.net.hangSend = null;
    await sleep(1200);
    const act = await h.ok<any[]>({ type: "getActivity" });
    const leaves = act.map((i) => i.leaf);
    expect(leaves).toContain(1);
  }, 60_000);

  it("keeps a late landed send when the wallet is locked before the work finishes, and writes it on unlock", async () => {
    const h: any = await boot();
    await h.setup();
    const deadlines = await import("../src/background/deadlines.ts");
    deadlines.setDeadlinesForTest({ exclusiveOpMs: 300 });
    let release!: () => void;
    h.net.hangSend = new Promise<void>((r: () => void) => { release = r; });
    const res = await h.send();
    expect(res.ok).toBe(false);
    expect(res.code).toBe("TIMEOUT");
    await h.ok({ type: "lock" });
    release();
    h.net.hangSend = null;
    await sleep(1200);
    expect((await h.ok<any>({ type: "getState" })).locked).toBe(true);
    deadlines.resetDeadlinesForTest();
    await h.ok({ type: "unlock", password: PASS });
    const act = await h.ok<any[]>({ type: "getActivity" });
    expect(act.map((i) => i.leaf)).toContain(1);
  }, 60_000);

  it("records a timed-out rotation in Activity after the proposal later lands", async () => {
    const h: any = await boot();
    await h.setup();
    const first = await h.call({ type: "executeRotation" });
    if (first.code === "BACKUP_REQUIRED") {
      await h.ok({ type: "exportBackup" });
      await h.ok({ type: "confirmBackup" });
    }
    const deadlines = await import("../src/background/deadlines.ts");
    deadlines.setDeadlinesForTest({ exclusiveOpMs: 400 });
    let release!: () => void;
    h.net.hangSend = new Promise<void>((r: () => void) => { release = r; });
    const res = await h.call({ type: "executeRotation" });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("TIMEOUT");
    release();
    h.net.hangSend = null;
    await sleep(1500);
    const act = await h.ok<any[]>({ type: "getActivity" });
    expect(act.some((i) => i.kind === "rotation-proposed" || i.kind === "rotation")).toBe(true);
  }, 60_000);

  it("records a timed-out daily-limit update in Activity after it later lands", async () => {
    const h: any = await boot();
    await h.setup();
    const deadlines = await import("../src/background/deadlines.ts");
    deadlines.setDeadlinesForTest({ exclusiveOpMs: 400 });
    let release!: () => void;
    h.net.hangSend = new Promise<void>((r: () => void) => { release = r; });
    const res = await h.call({ type: "setDailyLimit", dailyLimit: "0.05" });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("TIMEOUT");
    release();
    h.net.hangSend = null;
    await sleep(1500);
    const act = await h.ok<any[]>({ type: "getActivity" });
    expect(act.some((i) => i.kind === "daily-limit" && /daily limit/i.test(i.method ?? ""))).toBe(true);
  }, 60_000);
});
