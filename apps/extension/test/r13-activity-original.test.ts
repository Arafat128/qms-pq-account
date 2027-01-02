import { afterEach, describe, expect, it } from "vitest";
import { boot } from "./harness";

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
    expect(h.storedSigned(root)).toContain(1);
    release();
    h.net.hangSend = null;
    await sleep(1200);
    const act = await h.ok<any[]>({ type: "getActivity" });
    const leaves = act.map((i) => i.leaf);
    expect(leaves).toContain(1);
  }, 60_000);
});
