import { describe, expect, it } from "vitest";
import { boot, PASS, RECIPIENT } from "./harness";

describe("W4-03: lock mid-send does not resurrect cleared reviews or turn confirmed txs into LOCKED", () => {
  it("does not re-cache a cleared review when wallet locks before signing", async () => {
    const h = await boot();
    await h.setup();
    const rev = await h.ok<{ reviewId: string }>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });

    // Trigger lock() right as buildAndSend starts (before signing, while reading gasPrice).
    const origGasPrice = h.net.gasPrice.bind(h.net);
    let lockedOnce = false;
    h.net.gasPrice = async () => {
      if (!lockedOnce) {
        lockedOnce = true;
        await h.ok({ type: "lock" });
      }
      return origGasPrice();
    };

    const first = await h.call({ type: "send", reviewId: rev.reviewId });
    expect(first.ok).toBe(false);
    expect(first.code).toBe("LOCKED");
    // Review must NOT have been put back into the map after lockNow() cleared it.
    expect((first as any).reviewKept).toBeUndefined();

    // Unlock and try reusing the old reviewId: must be REVIEW_EXPIRED, not silently reusable.
    await h.ok({ type: "unlock", password: PASS });
    const second = await h.call({ type: "send", reviewId: rev.reviewId });
    expect(second.ok).toBe(false);
    expect(second.code).toBe("REVIEW_EXPIRED");
  }, 60_000);

  it("returns the confirmed tx result instead of LOCKED when wallet locks during receipt polling", async () => {
    const h = await boot();
    await h.setup();
    const rev = await h.ok<{ reviewId: string }>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });

    // Lock the wallet after the UserOp has already been submitted and while receipt() is called.
    const origReceipt = h.net.receipt.bind(h.net);
    let lockedOnce = false;
    h.net.receipt = async (hash) => {
      const r = await origReceipt(hash);
      if (r && !lockedOnce) {
        lockedOnce = true;
        await h.ok({ type: "lock" });
      }
      return r;
    };

    const res = await h.call<{ status: string; txHash: string | null }>({ type: "send", reviewId: rev.reviewId });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.status).toBe("included");
      expect(res.data.txHash).toBeTruthy();
    }
  }, 60_000);
});
