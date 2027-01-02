import { afterEach, describe, expect, it } from "vitest";
import { boot, PASS } from "./harness";

const T = 60_000;

describe("restore hang deadlines", () => {
  afterEach(async () => {
    const d = await import("../src/background/deadlines.ts");
    d.resetDeadlinesForTest();
  });

  it("an import queued behind a stalled exclusive op times out with a clear busy error", async () => {
    const h = await boot();
    await h.setup();
    const words = (await h.ok<any>({ type: "revealRecoveryPhrase", password: PASS })).words.join(" ");
    const { blob } = await h.ok<any>({ type: "exportBackup" });
    const deadlines = await import("../src/background/deadlines.ts");
    deadlines.setDeadlinesForTest({ importQueueWaitMs: 80, exclusiveOpMs: 30_000, restoreMs: 5_000 });

    let release!: () => void;
    h.net.hangSend = new Promise<void>((r) => { release = r; });
    const stalled = h.send();
    await new Promise((r) => setTimeout(r, 250));

    const t0 = Date.now();
    const res = await h.call({ type: "importBackup", blob, phrase: words, merge: true });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(res.ok).toBe(false);
    expect(res.code).toBe("BUSY");
    expect(res.error).toMatch(/busy with sending a transaction/i);
    expect(res.error).toMatch(/nothing was changed/i);

    release();
    h.net.hangSend = null;
    await stalled.catch(() => undefined);
  }, T);

  it("a hung chain read on the restore path hits the restore deadline", async () => {
    const h = await boot();
    await h.setup();
    const words = (await h.ok<any>({ type: "revealRecoveryPhrase", password: PASS })).words.join(" ");
    const { blob } = await h.ok<any>({ type: "exportBackup" });
    const deadlines = await import("../src/background/deadlines.ts");
    deadlines.setDeadlinesForTest({ importQueueWaitMs: 2_000, restoreMs: 2_500 });

    let release!: () => void;
    h.net.hangReads = new Promise<void>((r) => { release = r; });
    const t0 = Date.now();
    const res = await h.call({ type: "importBackup", blob, phrase: words, merge: true });
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(res.ok).toBe(false);
    expect(res.code).toBe("TIMEOUT");
    expect(res.error).toMatch(/timed out/i);
    expect((await h.ok<any>({ type: "getState" })).locked).toBe(false);

    release();
    h.net.hangReads = null;
  }, T);
});
