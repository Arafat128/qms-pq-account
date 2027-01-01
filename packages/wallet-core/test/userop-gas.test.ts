import { describe, expect, it } from "vitest";
import { defaultsMeetMinimums, USEROP_GAS } from "../src/useropGas.ts";

describe("shared UserOp gas config", () => {
  it("keeps every wallet default at or above the bundler minimum", () => {
    expect(defaultsMeetMinimums()).toBe(true);
    expect(USEROP_GAS.defaults.propose.preVerificationGas).toBeGreaterThan(82_685);
    expect(USEROP_GAS.minimums.verificationGas).toBeGreaterThanOrEqual(100_000);
  });
});
