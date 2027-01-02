import { describe, expect, it } from "vitest";
import { withLock } from "../src/lock.ts";

describe("withLock wait deadline", () => {
  it("fails clearly when a held lock is not released before the wait deadline", async () => {
    let release!: () => void;
    const held = withLock("restore-hang-test", () => new Promise<void>((r) => { release = r; }), 5_000);
    await new Promise((r) => setTimeout(r, 20));
    const t0 = Date.now();
    const err = await withLock("restore-hang-test", async () => "ran", 50).catch((e) => e);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(err.code).toBe("CHAIN");
    expect(String(err.message)).toMatch(/timed out waiting for the wallet lock/);
    release();
    await held;
  });
});
