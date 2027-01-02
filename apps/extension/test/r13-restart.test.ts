import { afterEach, describe, expect, it } from "vitest";
import { boot, PASS, RECIPIENT } from "./harness";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function snapshotLocal(h: any): Map<string, unknown> {
  return new Map([...h.local.m.entries()].map(([k, v]) => [k, structuredClone(v)]));
}

function restoreLocal(h: any, snap: Map<string, unknown>) {
  h.local.m.clear();
  for (const [k, v] of snap) h.local.m.set(k, structuredClone(v));
}

describe("R13-03 service-worker restart between TIMEOUT and landing", () => {
  afterEach(async () => {
    const d = await import("../src/background/deadlines.ts");
    d.resetDeadlinesForTest();
  });

  it("restores the timed-out send in Activity after a worker restart, then marks it included once it lands", async () => {
    const h: any = await boot();
    await h.setup();
    const deadlines = await import("../src/background/deadlines.ts");
    deadlines.setDeadlinesForTest({ exclusiveOpMs: 300 });
    let rejectHang!: (e: Error) => void;
    h.net.hangSend = new Promise<void>((_, rej) => { rejectHang = rej; });
    const res = await h.send();
    expect(res.ok).toBe(false);
    expect(res.code).toBe("TIMEOUT");

    const sealed = h.local.m.get("ext:lateActivity");
    expect(Array.isArray(sealed) && sealed.length > 0).toBe(true);
    expect(JSON.stringify(sealed)).not.toContain(RECIPIENT.toLowerCase());
    expect(JSON.stringify(sealed)).not.toContain(RECIPIENT);

    const snap = snapshotLocal(h);
    // End the old worker's in-flight submit without landing it, then restore disk to the TIMEOUT snapshot.
    rejectHang(new Error("worker restarted"));
    h.net.hangSend = null;
    await sleep(800);
    restoreLocal(h, snap);

    const h2: any = await boot({ restart: { net: h.net, local: h.local } });
    await h2.ok({ type: "unlock", password: PASS });
    const pendingAct = await h2.ok<any[]>({ type: "getActivity" });
    expect(pendingAct.map((i) => i.leaf)).toContain(1);
    expect(pendingAct.find((i) => i.leaf === 1)?.status).toBe("pending");

    await h2.core().resendPending(h2.account().id);
    await sleep(200);
    const landed = await h2.ok<any[]>({ type: "getActivity" });
    expect(landed.find((i) => i.leaf === 1)?.status).toBe("included");
  }, 60_000);
});
