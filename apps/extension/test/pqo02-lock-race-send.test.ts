import { describe, expect, it } from "vitest";
import { boot, PASS, RECIPIENT } from "./harness";

describe("PQO-02: lockNow() must not abort/corrupt an in-flight send after broadcast", () => {
  it("completes send and records Activity when lock fires while bundler.send is in flight", async () => {
    const h = await boot();
    await h.setup();
    const review = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });

    // Hook bundler.send so lock() fires mid-broadcast (simulating auto-lock timer or manual lock racing send).
    const origSend = h.net.send.bind(h.net);
    let broadcastCount = 0;
    let lockPromise: Promise<any> | null = null;
    h.net.send = async (op: any) => {
      broadcastCount++;
      const res = await origSend(op);
      // Wallet locks right as the UserOp finishes broadcasting (before handlers.send records Activity).
      lockPromise = h.call({ type: "lock" });
      await new Promise((r) => setTimeout(r, 10));
      return res;
    };

    const sent: any = await h.call({ type: "send", reviewId: review.reviewId });
    if (lockPromise) await lockPromise;

    // The op WAS broadcast on-chain!
    expect(broadcastCount).toBe(1);
    // Regression assertion: send must still succeed and return its txHash, not throw LOCKED after moving funds!
    expect(sent.ok, JSON.stringify(sent)).toBe(true);
    expect(sent.data?.txHash).toBeTruthy();

    // Unlock and confirm Activity was recorded (not silently lost).
    await h.ok({ type: "unlock", password: PASS });
    const act = await h.ok<any[]>({ type: "getActivity" });
    expect(act.some((item) => item.txHash === sent.data?.txHash)).toBe(true);
  }, 120_000);
});
