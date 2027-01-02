import { expect, it } from "vitest";
import { boot, PASS } from "./harness";

it("an unresolved timed-out daily-limit entry is stored only once", async () => {
  const h: any = await boot(); await h.setup();
  await h.ok({ type: "exportBackup" }); await h.ok({ type: "confirmBackup" });
  const c = h.core();
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  c.setDailyLimit = async () => { await gate; throw new Error("failed before signing"); };
  const d = await import("../src/background/deadlines.ts");
  try {
    d.setDeadlinesForTest({ exclusiveOpMs: 1200 });
    const r = await h.call({ type: "setDailyLimit", dailyLimit: "0.005" });
    expect(r.code).toBe("TIMEOUT");
    d.resetDeadlinesForTest();
    release();
    await new Promise(r => setTimeout(r, 200));
    await h.ok({ type: "getActivity" });
    await h.ok({ type: "getActivity" });
    await h.ok({ type: "lock" }); await h.ok({ type: "unlock", password: PASS });
    let rows: any[] = [];
    for (let i = 0; i < 40; i++) {
      rows = (await h.ok<any[]>({ type: "getActivity" })).filter(a => a.kind === "daily-limit");
      if (rows.length === 1 && rows[0].status === "reverted") break;
      await new Promise(r => setTimeout(r, 50));
    }
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("reverted");
    expect(String(rows[0].reason ?? "")).toMatch(/not sent|failed/i);
  } finally { release(); d.resetDeadlinesForTest(); }
}, 30000);
