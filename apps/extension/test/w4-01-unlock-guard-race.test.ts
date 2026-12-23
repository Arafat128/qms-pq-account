import { describe, expect, it } from "vitest";
import { boot, PASS } from "./harness";

describe("W4-01: unlock and revealRecoveryPhrase rate-limit serialization", () => {
  it("enforces backoff and preserves failure count across concurrent wrong-password unlock attempts", async () => {
    const h = await boot();
    await h.ok({ type: "createVault", password: PASS });
    await h.ok({ type: "lock" });

    // Fire 5 concurrent wrong-password unlock requests.
    // Expected: attempts 1-3 fail with BAD_PASSPHRASE (setting fails=3 and retryAt > now),
    // and attempts 4-5 are rejected immediately with RATE_LIMITED.
    const replies = await Promise.all(
      Array.from({ length: 5 }, (_, i) => h.call({ type: "unlock", password: "Wrong-Password-Attempt-" + i })),
    );
    const bad = replies.filter((r) => !r.ok && r.code === "BAD_PASSPHRASE");
    const limited = replies.filter((r) => !r.ok && r.code === "RATE_LIMITED");
    const guard = h.local.m.get("ext:unlockGuard") as { fails: number; retryAt: number } | undefined;

    expect(bad.length).toBe(3);
    expect(limited.length).toBe(2);
    expect(guard?.fails).toBeGreaterThanOrEqual(3);
    expect(guard?.retryAt).toBeGreaterThan(Date.now());
  }, 60_000);

  it("enforces backoff across concurrent wrong-password revealRecoveryPhrase attempts", async () => {
    const h = await boot();
    await h.ok({ type: "createVault", password: PASS });
    await h.ok({ type: "newRecoveryPhrase" });

    const replies = await Promise.all(
      Array.from({ length: 5 }, (_, i) => h.call({ type: "revealRecoveryPhrase", password: "Wrong-Reveal-Attempt-" + i })),
    );
    const bad = replies.filter((r) => !r.ok && r.code === "BAD_PASSPHRASE");
    const limited = replies.filter((r) => !r.ok && r.code === "RATE_LIMITED");
    const guard = h.local.m.get("ext:unlockGuard") as { fails: number; retryAt: number } | undefined;

    expect(bad.length).toBe(3);
    expect(limited.length).toBe(2);
    expect(guard?.fails).toBeGreaterThanOrEqual(3);
    expect(guard?.retryAt).toBeGreaterThan(Date.now());
  }, 60_000);
});
