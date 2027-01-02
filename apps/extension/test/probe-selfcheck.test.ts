import { afterEach, describe, expect, it, vi } from "vitest";
import { boot, PASS, RECIPIENT } from "./harness";
import { userOpHash } from "../../../packages/wallet-core/src/userop.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const dl = () => import("../src/background/deadlines.ts");
const J = (v: any) => JSON.stringify(v, (_, x) => typeof x === "bigint" ? x.toString() : x);
function gate() { let release!: () => void; const p = new Promise<void>((r) => { release = r; }); return { p, release }; }
async function until(fn: () => any | Promise<any>, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await sleep(20); }
  throw new Error("condition not reached");
}
async function within<T>(label: string, p: Promise<T>, ms = 1000): Promise<T> {
  const t = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  void p.then(() => console.log("timing", label, Math.round(performance.now() - t)), () => undefined);
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(label + " did not respond in " + ms + " ms")), ms); })]);
  } finally { clearTimeout(timer); }
}
const walletStore = (h: any) => J([...h.local.m].filter(([k]: any) => k.startsWith("core:")).sort());
async function backup(h: any) {
  const words = (await h.ok<any>({ type: "revealRecoveryPhrase", password: PASS })).words.join(" ");
  const { blob } = await h.ok<any>({ type: "exportBackup" });
  await h.ok({ type: "confirmBackup" });
  return { blob, phrase: words, merge: true };
}
async function journal(h: any) {
  const raw = await h.core().getAppData("deferred-activity-key");
  const keys = JSON.parse(raw);
  const { openDeferred } = await import("../src/background/deferredActivity.ts");
  return Promise.all(((h.local.m.get("ext:lateActivity") ?? []) as any[]).map((s) => openDeferred<any>(keys.privateKey, s)));
}
function privacy(h: any, hashes: string[] = []) {
  for (const [area, store] of [["local", h.local], ["session", h.session]] as const) {
    for (const [k, v] of store.m) {
      // Pre-existing core records keep signed operations for identical rebroadcast.
      if (area === "local" && (k.startsWith("core:qms-pq/pendop/") || k.startsWith("core:qms-pq/rotop/"))) continue;
      const s = J(v).toLowerCase();
      expect(s, area + ":" + k).not.toContain(RECIPIENT.slice(2).toLowerCase());
      expect(s, area + ":" + k).not.toContain("1000000000000");
      if (k.startsWith("ext:lateActivity") || k.startsWith("ext:deferredActivity")) {
        for (const hash of hashes) expect(s).not.toContain(hash.slice(2).toLowerCase());
        for (const e of v as any[]) expect(Object.keys(e).sort()).toEqual(["data", "ephemeral", "iv"]);
      }
    }
  }
}

describe("self-check", () => {
  afterEach(async () => { vi.restoreAllMocks(); (await dl()).resetDeadlinesForTest(); });

  it("activity, lock, unlock and state respond under 1s while a send never returns", async () => {
    const h: any = await boot(); await h.setup();
    const b = await backup(h);
    const never = gate(); const landed = gate();
    const orig = h.net.send.bind(h.net); const ops: any[] = [];
    h.net.send = async (op: any) => { ops.push(op); await never.p; return orig(op); };
    (await dl()).setDeadlinesForTest({ exclusiveOpMs: 1500 });
    try {
      const r = await h.send();
      expect(r.code).toBe("TIMEOUT");
      expect(ops).toHaveLength(1);
      const hash = userOpHash({ ...ops[0], signature: "0x" }, 19480);
      (await dl()).setDeadlinesForTest({ exclusiveOpMs: 300, importQueueWaitMs: 100 });

      const landedOrig = h.net.landedUserOps.bind(h.net);
      h.net.landedUserOps = async (a: any) => { await landed.p; return landedOrig(a); };

      const rows = await within("getActivity", h.ok<any[]>({ type: "getActivity" }));
      expect(rows.filter((x) => x.userOpHash?.toLowerCase() === hash.toLowerCase())).toHaveLength(1);
      expect((await within("getState", h.ok<any>({ type: "getState" }))).locked).toBe(false);

      const root = h.account().keys[0].root;
      expect(h.storedSigned(root)).toEqual([0, 1]);

      const before = h.storedSigned(root);
      const imp = await h.call({ type: "importBackup", ...b });
      expect(imp.code).toBe("BUSY");
      expect(h.storedSigned(root)).toEqual(before);

      privacy(h, [hash]);
      expect((await within("lock", h.ok<any>({ type: "lock" }))).locked).toBe(true);
      expect((await within("getState locked", h.ok<any>({ type: "getState" }))).locked).toBe(true);
      // Unlock includes argon2 and can take a few seconds under load. It must finish while the send is still stalled.
      expect((await within("unlock", h.ok<any>({ type: "unlock", password: PASS }), 10_000)).locked).toBe(false);
      expect(ops).toHaveLength(1);
      expect((await h.ok<any[]>({ type: "getActivity" })).some((x) => x.leaf === 1 && x.status === "included")).toBe(false);
      await within("getActivity after unlock", h.ok({ type: "getActivity" }));
      for (const l of h.listeners.startup) l();
      await within("getState after startup", h.ok({ type: "getState" }));
      expect(ops).toHaveLength(1);

      (await dl()).resetDeadlinesForTest();
      landed.release(); never.release();
      await until(async () => (await h.ok<any[]>({ type: "getActivity" })).some((x) => x.leaf === 1 && x.status === "included"));
      h.net.send = orig;
      const third = await h.send();
      expect(third.ok, J(third)).toBe(true);
      expect(h.storedSigned(root)).toEqual([0, 1, 2]);
      const final = await h.ok<any[]>({ type: "getActivity" });
      expect(final.filter((x) => x.leaf === 1)).toHaveLength(1);
      privacy(h, [hash]);
    } finally { landed.release(); never.release(); }
  }, 30000);

  it("a send queued behind a timed-out send waits and then signs a distinct leaf", async () => {
    const h: any = await boot(); await h.setup();
    const g = gate();
    const orig = h.net.send.bind(h.net);
    const ops: any[] = [];
    h.net.send = async (op: any) => { ops.push(op); if (ops.length === 1) await g.p; return orig(op); };
    try {
      (await dl()).setDeadlinesForTest({ exclusiveOpMs: 1500 });
      expect((await h.send()).code).toBe("TIMEOUT");
      (await dl()).resetDeadlinesForTest();
      const second = h.send();
      await sleep(500);
      const root = h.account().keys[0].root;
      expect(ops).toHaveLength(1);
      expect(h.storedSigned(root)).toEqual([0, 1]);
      g.release();
      const res = await second;
      expect(res.ok, J(res)).toBe(true);
      expect(h.storedSigned(root)).toEqual([0, 1, 2]);
      await sleep(200);
      const rows = await h.ok<any[]>({ type: "getActivity" });
      expect(rows.map((x) => x.leaf).sort()).toEqual([0, 1, 2]);
    } finally { g.release(); }
  }, 30000);

  it.each(["merged", "fresh"])("timed-out %s restore writes nothing before its checks finish", async (mode) => {
    const src: any = await boot(); await src.setup();
    const b = await backup(src);
    let h = src;
    let req: any = { type: "importBackup", ...b };
    if (mode === "fresh") {
      h = await boot();
      req = { type: "importBackup", blob: b.blob, phrase: b.phrase, password: PASS, merge: false };
    }
    await sleep(100);
    const g = gate();
    h.net.hangReads = g.p;
    const before = walletStore(h);
    const writes: string[] = [];
    const set = h.local.set.bind(h.local), rem = h.local.remove.bind(h.local);
    h.local.set = async (o: any) => { writes.push(...Object.keys(o).filter((k) => k.startsWith("core:") || k === "ext:recovery" || k === "ext:meta")); return set(o); };
    h.local.remove = async (k: any) => { writes.push(...(Array.isArray(k) ? k : [k]).filter((x: string) => x.startsWith("core:"))); return rem(k); };
    (await dl()).setDeadlinesForTest({ restoreMs: 1500 });
    try {
      const r = await h.call(req);
      expect(r.code, J(r)).toBe("TIMEOUT");
      expect(writes).toEqual([]);
      expect(walletStore(h)).toBe(before);
    } finally {
      // Lock before releasing so the expired restore cannot continue into a new state.
      await h.ok({ type: "lock" });
    }
    if (mode === "merged") {
      h.net.hangReads = null; g.release();
      await sleep(300);
      expect(writes).toEqual([]);
    }
    h.local.set = set; h.local.remove = rem;
  }, 30000);

  it.each(["new timeout", "hash link"])("preserves concurrent journal writes: %s", async (mode) => {
    const h: any = await boot(); await h.setup();
    const g1 = gate(), g2 = gate(), beforeSign = gate(), readGate = gate();
    const orig = h.net.send.bind(h.net);
    const ops: any[] = [];
    const c = h.core();
    const readOrig = c.storedPendingSends.bind(c);
    const buildOrig = c.buildAndSend.bind(c);
    let blocked = 0;
    try {
      h.net.send = async (op: any) => { ops.push(op); await (ops.length === 1 ? g1.p : g2.p); return orig(op); };
      (await dl()).setDeadlinesForTest({ exclusiveOpMs: 1500 });
      expect((await h.send()).code).toBe("TIMEOUT");

      c.storedPendingSends = async (...args: any[]) => {
        blocked++;
        await readGate.p;
        return readOrig(...args);
      };
      await h.ok({ type: "getActivity" });
      await until(() => blocked > 0);

      if (mode === "hash link") {
        c.buildAndSend = async (...args: any[]) => { await beforeSign.p; return buildOrig(...args); };
      }
      g1.release();
      await until(() => (h.local.m.get("ext:lateActivity") ?? []).length === 0);
      expect((await h.send()).code).toBe("TIMEOUT");
      if (mode === "hash link") {
        expect(ops).toHaveLength(1);
        beforeSign.release();
        await until(() => ops.length === 2);
        await until(async () => (await journal(h)).some((d: any) => d.linkOnly));
      }
      expect(ops).toHaveLength(2);
      const hash2 = userOpHash({ ...ops[1], signature: "0x" }, 19480).toLowerCase();
      const during = await journal(h);
      expect(during.some((d: any) => d.item.userOpHash?.toLowerCase() === hash2)).toBe(true);

      c.storedPendingSends = readOrig;
      readGate.release();
      await sleep(500);
      const after = await journal(h);
      console.log("journal", mode, during.map((d: any) => [d.item.leaf, !!d.linkOnly]), after.map((d: any) => [d.item.leaf, !!d.linkOnly]));
      expect(after.some((d: any) => d.item.userOpHash?.toLowerCase() === hash2)).toBe(true);
    } finally {
      c.storedPendingSends = readOrig;
      readGate.release(); beforeSign.release(); g1.release(); g2.release();
      await sleep(100);
    }
  }, 30000);

  it("never-landed signed send stays pending after the receipt deadline until it lands", async () => {
    const h: any = await boot(); await h.setup();
    const g = gate();
    let op: any;
    const orig = h.net.send.bind(h.net);
    const id = (await h.ok<any>({ type: "getState" })).activeAccountId;
    try {
      h.core().receiptTimeoutMs = 60_000;
      h.net.send = async (x: any) => { op = x; await g.p; throw new Error("worker stopped"); };
      (await dl()).setDeadlinesForTest({ exclusiveOpMs: 1500 });
      expect((await h.send()).code).toBe("TIMEOUT");
      (await dl()).resetDeadlinesForTest();
      const hash = userOpHash({ ...op, signature: "0x" }, 19480).toLowerCase();
      const snap = structuredClone([...h.local.m]);
      await h.ok({ type: "lock" });
      h.core().receiptTimeoutMs = 20;
      g.release(); await sleep(200);
      h.net.send = orig;
      h.local.m.clear(); for (const [k, v] of snap as any[]) h.local.m.set(k, v);

      const h2: any = await boot({ restart: { net: h.net, local: h.local } });
      await h2.ok({ type: "unlock", password: PASS });
      await sleep(150);
      for (let i = 0; i < 3; i++) {
        const rows = (await h2.ok<any[]>({ type: "getActivity" })).filter((x) => x.userOpHash?.toLowerCase() === hash);
        expect(rows.map((x) => x.status)).toEqual(["pending"]);
        await sleep(100);
      }
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now + 120_000);
      try {
        await h2.ok({ type: "getActivity" });
        await sleep(300);
        {
          const rows = (await h2.ok<any[]>({ type: "getActivity" })).filter((x) => x.userOpHash?.toLowerCase() === hash);
          expect(rows.map((x) => x.status)).toEqual(["pending"]);
        }
        const all = await h2.ok<any[]>({ type: "getActivity" });
        expect(all).toHaveLength(2);
        expect((await h2.core().storedPendingSends(id)).map((x: any) => x.userOpHash.toLowerCase())).toContain(hash);

        await orig(op);
        await until(async () => (await h2.ok<any[]>({ type: "getActivity" })).some((x) => x.userOpHash?.toLowerCase() === hash && x.status === "included"));
        const final = await h2.ok<any[]>({ type: "getActivity" });
        expect(final).toHaveLength(2);
      } finally { clock.mockRestore(); }
    } finally { g.release(); }
  }, 30000);
});
