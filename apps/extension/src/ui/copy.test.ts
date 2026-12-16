import { describe, expect, it } from "vitest";
import type { RotationStepView } from "../shared/messages";
import { fundsNotice, LOOKALIKE_WARNING, pendingSendsSummary, RELEASE_WARNING, releasedToast, stepHints, stepTitle, stepTone, WATCH_RESTART_HINT } from "./copy";

const step = (p: Partial<RotationStepView>): RotationStepView => ({ phase: "proposed", txHash: null, executeAfter: 100, pending: false, message: null, ...p });

describe("rotation step wording", () => {
  it("propose-pending: 'Proposal submitted, not confirmed', warn, never success", () => {
    const s = step({ phase: "propose-pending", pending: true, executeAfter: null });
    expect(stepTitle(s)).toBe("Proposal submitted, not confirmed");
    expect(stepTone(s)).toBe("warn");
    expect(stepHints(s)).toContain("Submitted; not included yet. Check again in a minute.");
  });
  it("finalize-pending and finalize-failed", () => {
    expect(stepTitle(step({ phase: "finalize-pending", pending: true }))).toBe("Activation submitted, not confirmed");
    expect(stepTone(step({ phase: "finalize-pending", pending: true }))).toBe("warn");
    expect(stepTitle(step({ phase: "finalize-failed" }))).toBe("New key not activated");
    expect(stepTone(step({ phase: "finalize-failed" }))).toBe("danger");
  });
  it("a resent proposal keeps the not-confirmed title", () => {
    expect(stepTitle(step({ phase: "propose-pending", pending: true, resent: true }))).toBe("Proposal submitted, not confirmed");
  });
  it("proposed without executeAfter is 'not confirmed'; confirmed proposal is ok", () => {
    expect(stepTitle(step({ executeAfter: null }))).toBe("Proposal not confirmed");
    expect(stepTone(step({ executeAfter: null }))).toBe("warn");
    expect(stepTitle(step({}))).toBe("Rotation proposed");
    expect(stepTone(step({}))).toBe("ok");
  });
  it("cleared and repending are danger", () => {
    expect(stepTone(step({ phase: "propose-cleared" }))).toBe("danger");
    expect(stepTitle(step({ phase: "cancelled-but-repending" }))).toBe("Cancelled, but a rotation is pending again");
  });
  it("cancel and finalize", () => {
    expect(stepTitle(step({ phase: "cancelled", pending: true }))).toBe("Cancel submitted");
    expect(stepTitle(step({ phase: "cancelled" }))).toBe("Rotation cancelled");
    expect(stepTitle(step({ phase: "finalized" }))).toBe("New key active");
    expect(stepHints(step({ phase: "finalized" }))).toEqual(["Make a fresh backup now."]);
    expect(stepHints(step({ phase: "half-pending" }))[0]).toMatch(/delay didn't start/);
  });
});

describe("review funds wording", () => {
  it("nothing when funds are fine", () => expect(fundsNotice({ insufficient: false, fundsProblem: null, pendingHeldWei: "0" })).toBeNull());
  it("not enough funds", () => {
    const n = fundsNotice({ insufficient: true, fundsProblem: "insufficient", pendingHeldWei: "0" })!;
    expect(n.title).toBe("Insufficient balance");
    expect(n.body).not.toMatch(/pending/);
  });
  it("not enough funds because of pending sends points to the release option", () => {
    const n = fundsNotice({ insufficient: true, fundsProblem: "insufficient", pendingHeldWei: "5" })!;
    expect(n.body).toMatch(/still pending/);
    expect(n.body).toMatch(/release it in Settings/);
  });
  it("couldn't read the balance is not called insufficient", () => {
    const n = fundsNotice({ insufficient: true, fundsProblem: "unavailable", pendingHeldWei: "0" })!;
    expect(n.title).toBe("Balance unavailable");
    expect(n.body).toMatch(/Couldn't read this account's balance/);
    expect(n.body).not.toMatch(/doesn't cover/);
  });
});

describe("pending sends card", () => {
  it("summary singular and plural", () => {
    expect(pendingSendsSummary(1)).toMatch(/^1 earlier send has no confirmation yet/);
    expect(pendingSendsSummary(3)).toMatch(/^3 earlier sends have no confirmation yet/);
  });
  it("release warning explains the risk before confirming", () => {
    expect(RELEASE_WARNING).toMatch(/sure they can't be included/);
    expect(RELEASE_WARNING).toMatch(/one-time signature/);
  });
  it("release toast", () => {
    expect(releasedToast(0)).toBe("No pending sends to release");
    expect(releasedToast(1)).toBe("Released 1 pending send");
    expect(releasedToast(2)).toBe("Released 2 pending sends");
  });
});

describe("public copy", () => {
  it("never shows local paths, env names or dev details", () => {
    const all = [LOOKALIKE_WARNING, WATCH_RESTART_HINT, RELEASE_WARNING, pendingSendsSummary(2)].join(" ");
    expect(all).not.toMatch(/[A-Z]:\\|\/Users\/|\.env|localhost|127\.0\.0\.1|chrome\.storage|TODO/i);
  });
});
