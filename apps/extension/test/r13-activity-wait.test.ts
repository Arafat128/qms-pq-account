import { afterEach, describe, expect, it } from "vitest";
import { boot, PASS, RECIPIENT } from "./harness";
import { userOpHash } from "../../../packages/wallet-core/src/userop.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dl = () => import("../src/background/deadlines.ts");
const J = (v: any) => JSON.stringify(v, (_, x) => typeof x === "bigint" ? x.toString() : x);
const log = (n: string, v: any) => console.log(n, J(v));
function gate() { let release!: () => void; const p = new Promise<void>((r) => { release = r; }); return { p, release }; }
async function act(h: any) { return (await h.ok<any[]>({ type: "getActivity" })).map((a) => ({ kind: a.kind, status: a.status, leaf: a.leaf, hash: a.userOpHash, to: a.to, valueWei: a.valueWei })); }
const brief = (a: any[]) => a.map((x) => [x.kind, x.status, x.leaf, x.hash?.slice(-8) ?? null]);
const late = (h: any) => (h.local.m.get("ext:lateActivity") as any[] | undefined)?.length ?? 0;
async function relock(h: any) { await h.ok({ type: "lock" }); await h.ok({ type: "unlock", password: PASS }); await sleep(150); }

describe("Activity after timeout", () => {
  afterEach(async () => { (await dl()).resetDeadlinesForTest(); });
  it("getActivity and unlock respond quickly while a timed-out send is still stalled", async () => {
    const h: any = await boot(); await h.setup();
    await h.ok({ type: "lock" });
    const baselineStart = Date.now();
    await h.ok({ type: "unlock", password: PASS });
    const unlockBaseline = Date.now() - baselineStart;

    const g = gate(); let op: any;
    const orig = h.net.send.bind(h.net);
    h.net.send = async (x: any) => { op = x; await g.p; return orig(x); };
    (await dl()).setDeadlinesForTest({ exclusiveOpMs: 1200 });
    let r: any;
    try {
      r = await h.send(); expect(r.code).toBe("TIMEOUT");
      (await dl()).resetDeadlinesForTest();
      const hash = userOpHash({ ...op, signature: "0x" }, 19480).toLowerCase();
      const raw = J(h.local.m.get("ext:lateActivity")).toLowerCase();
      expect(late(h)).toBeGreaterThan(0);
      expect(raw).not.toContain(RECIPIENT.slice(2).toLowerCase());
      expect(raw).not.toContain("1000000000000");
      expect(raw).not.toContain(hash.slice(2));

      const activityStart = Date.now();
      const timelyAct = await Promise.race([act(h).then((rows) => ({ rows, ms: Date.now() - activityStart })), sleep(1000).then(() => null)]);
      log("activity timely", timelyAct && { ms: timelyAct.ms, rows: brief(timelyAct.rows) });
      expect(timelyAct).not.toBeNull();
      expect(timelyAct!.ms).toBeLessThan(1000);
      expect(timelyAct!.rows.some((x) => x.leaf === 1 && (x.status === "pending" || x.hash?.toLowerCase() === hash))).toBe(true);

      await h.ok({ type: "lock" });
      const unlockStart = Date.now();
      // Unlock includes argon2 (about 2-3s under load), so compare with this run's baseline and allow generous slack.
      const unlockLimit = Math.max(10_000, unlockBaseline * 3 + 3_000);
      const timelyUnlock = await Promise.race([h.ok({ type: "unlock", password: PASS }).then(() => Date.now() - unlockStart), sleep(unlockLimit).then(() => null)]);
      log("unlock timely", { timelyUnlock, unlockBaseline, unlockLimit, stalled: true });
      expect(timelyUnlock).not.toBeNull();
      expect(timelyUnlock!).toBeLessThan(unlockLimit);
      expect((await act(h)).some((x) => x.hash?.toLowerCase() === hash && x.status === "included")).toBe(false);
      expect(g.p).toBeInstanceOf(Promise);

      g.release(); h.net.send = orig;
      await sleep(1000);
      await relock(h);
      const results = await Promise.all([act(h), act(h)]);
      const h2: any = await boot({ restart: { net: h.net, local: h.local } });
      await h2.ok({ type: "unlock", password: PASS });
      let after: any[] = [];
      for (let i = 0; i < 40; i++) {
        after = await act(h2);
        if (after.some((x) => x.hash?.toLowerCase() === hash && x.status === "included")) break;
        await sleep(50);
      }
      log("combined", { results: results.map(brief), after: brief(after), late: late(h2) });
      expect(after.filter((x) => x.hash?.toLowerCase() === hash).map((x) => x.status)).toEqual(["included"]);
      expect(after).toHaveLength(2);
    } finally { g.release(); h.net.send = orig; }
  }, 60000);
});
