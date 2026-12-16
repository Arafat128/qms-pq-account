import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { LeafStore, CONFLICT } from "../src/leafstate.ts";
import { MemoryStorage, STORAGE_KEYS } from "../src/storage.ts";
import { CrashError, CrashingStorage } from "./helpers/util.ts";

const ROOT = "11".repeat(32);
const KEY = new Uint8Array(32).fill(9);
const msg = (n: number) => n.toString(16).padStart(64, "0");
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? (e instanceof CrashError ? "CRASH" : String(e)); } };

describe("LeafStore write-ahead state", () => {
  it("reserve is durable before it returns; bind refuses a second message; assertBound re-reads storage", async () => {
    const st = new MemoryStorage();
    const ls = new LeafStore(st, KEY);
    await ls.init(ROOT, 0);
    expect(await ls.reserve(ROOT, 1024)).toBe(0);
    expect((await new LeafStore(st, KEY).load(ROOT)).state!.next).toBe(1);
    await ls.bind(ROOT, 0, msg(1));
    await ls.bind(ROOT, 0, msg(1));
    expect(await code(ls.bind(ROOT, 0, msg(2)))).toBe("LEAF_REUSE_REFUSED");
    expect(await code(ls.bind(ROOT, 5, msg(2)))).toBe("LEAF_REUSE_REFUSED");
    await ls.assertBound(ROOT, 0, msg(1));
    expect(await code(ls.assertBound(ROOT, 0, msg(2)))).toBe("LEAF_REUSE_REFUSED");
    expect(await code(ls.init(ROOT, 0))).toBe("LEAF_STATE");
  });

  it("reports tampering, a wrong MAC key and disagreeing copies as unclear; fastForward never goes backward", async () => {
    const st = new MemoryStorage();
    const ls = new LeafStore(st, KEY);
    await ls.init(ROOT, 0);
    for (let i = 0; i < 5; i++) await ls.reserve(ROOT, 1024);
    const a = JSON.parse((await st.get(STORAGE_KEYS.leafA(ROOT)))!);
    a.next = 1;
    await st.set(STORAGE_KEYS.leafA(ROOT), JSON.stringify(a));
    const l = await ls.load(ROOT);
    expect(l.status).toBe("unclear");
    expect(l.state!.next).toBe(5);
    expect(await code(ls.reserve(ROOT, 1024))).toBe("LEAF_STATE");
    expect((await new LeafStore(st, new Uint8Array(32).fill(1)).load(ROOT)).status).toBe("unclear");
    const ff = await ls.fastForward(ROOT, 0, 3);
    expect(ff.next).toBe(5);
    expect((await ls.fastForward(ROOT, 0, 40)).next).toBe(40);
    expect((await ls.load(ROOT)).status).toBe("ok");
    await st.remove(STORAGE_KEYS.leafB(ROOT));
    expect((await ls.load(ROOT)).status).toBe("ok");
    await st.remove(STORAGE_KEYS.leafA(ROOT));
    expect((await ls.load(ROOT)).status).toBe("missing");
  });

  it("copies that bind one leaf to different messages poison that leaf", async () => {
    const st = new MemoryStorage();
    const ls = new LeafStore(st, KEY);
    await ls.init(ROOT, 0);
    await ls.reserve(ROOT, 1024);
    await ls.bind(ROOT, 0, msg(1));
    const goodA = (await st.get(STORAGE_KEYS.leafA(ROOT)))!;
    await st.set(STORAGE_KEYS.leafA(ROOT), (await st.get(STORAGE_KEYS.leafB(ROOT)))!);
    const other = new LeafStore(new MemoryStorage(), KEY);
    await other.init(ROOT, 0); await other.reserve(ROOT, 1024); await other.bind(ROOT, 0, msg(2));
    await st.set(STORAGE_KEYS.leafB(ROOT), (await (other as any).storage.get(STORAGE_KEYS.leafB(ROOT)))!);
    await st.set(STORAGE_KEYS.leafA(ROOT), goodA);
    const l = await ls.load(ROOT);
    expect(l.status).toBe("unclear");
    expect(l.state!.signed[0]).toBe(CONFLICT);
    await ls.fastForward(ROOT, 0, 2);
    expect(await code(ls.assertBound(ROOT, 0, msg(1)))).toBe("LEAF_REUSE_REFUSED");
    expect(await code(ls.assertBound(ROOT, 0, msg(2)))).toBe("LEAF_REUSE_REFUSED");
  });

  it("property: with crashes at any write, a leaf is never handed out twice nor bound to two messages", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({ crashAt: fc.option(fc.integer({ min: 1, max: 6 }), { nil: undefined }), bind: fc.boolean() }), { minLength: 1, maxLength: 40 }),
      async (steps) => {
        const st = new CrashingStorage();
        await new LeafStore(st, KEY).init(ROOT, 0);
        const handed = new Map<number, string | null>();
        let lastNext = 0, m = 0;
        for (const s of steps) {
          st.sets = 0; st.crashAt = s.crashAt ?? Infinity;
          const ls = new LeafStore(st, KEY);
          try {
            const pre = await ls.load(ROOT);
            if (pre.status !== "ok") await ls.fastForward(ROOT, 0, (pre.state?.next ?? 0) + 16);
            const q = await ls.reserve(ROOT, 1024);
            expect(handed.has(q)).toBe(false);
            handed.set(q, null);
            if (s.bind) { const mm = msg(++m); await ls.bind(ROOT, q, mm); await ls.assertBound(ROOT, q, mm); handed.set(q, mm); }
          } catch (e) { if (!(e instanceof CrashError)) throw e; }
          st.crashAt = Infinity;
          const after = await new LeafStore(st, KEY).load(ROOT);
          const next = after.state?.next ?? 0;
          expect(next).toBeGreaterThanOrEqual(lastNext);
          lastNext = next;
          for (const q of handed.keys()) expect(q).toBeLessThan(next);
          for (const [q, mm] of Object.entries(after.state?.signed ?? {})) if (handed.get(Number(q))) expect(mm).toBe(handed.get(Number(q)));
        }
      }), { numRuns: 300 });
  });
});
