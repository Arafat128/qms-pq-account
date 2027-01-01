// v1.1.3 mass check, second pass:
// MC-04 a native QMS amount above the balance reports "Not enough QMS" even when the bundler estimate fails.
// MC-05 displayed amounts never drop non-zero digits past the shown fraction (1.00000001 WBTC is not "1").
import { describe, expect, it } from "vitest";
import { boot, RECIPIENT } from "./harness";
import { formatUnits } from "../src/shared/validate";

const T = 120_000;

describe("v1.1.3 mass check, second pass", () => {
  it("MC-04 native amount above the balance reports Not enough QMS when the estimate fails", async () => {
    const h = await boot(); await h.setup();
    const { CoreError } = await import("@qms-pq/wallet-core");
    h.net.estimate = async () => { throw new CoreError("BUNDLER", "eth_estimateUserOperationGas: execution reverted"); };
    const r = await h.call<any>({ type: "reviewSend", to: RECIPIENT, amount: "5000" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("INSUFFICIENT_FUNDS");
    expect(r.error).toMatch(/Not enough QMS/);
  }, T);

  it("MC-04 a native amount within the balance still reports an estimate failure as is", async () => {
    const h = await boot(); await h.setup();
    const { CoreError } = await import("@qms-pq/wallet-core");
    h.net.estimate = async () => { throw new CoreError("BUNDLER", "eth_estimateUserOperationGas: execution reverted"); };
    const r = await h.call<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.001" });
    expect(r.ok).toBe(false);
    expect(r.code).not.toBe("INSUFFICIENT_FUNDS");
  }, T);

  it("MC-05 keeps non-zero digits beyond the displayed fraction", () => {
    expect(formatUnits(100_000_001n, 6, 8)).toBe("1.00000001");
    expect(formatUnits(1_000_000_000_000_000_001n, 6, 18)).toBe("1.000000000000000001");
    expect(formatUnits(1_234_567_890_000_000_000n, 6, 18)).toBe("1.23456789");
    expect(formatUnits(1_500_000_000_000_000_000n, 6, 18)).toBe("1.5");
    expect(formatUnits(1n, 6, 18)).toBe("0.000000000000000001");
    expect(formatUnits(2_000_000n, 6, 6)).toBe("2");
  });
});
