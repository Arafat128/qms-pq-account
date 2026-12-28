import { describe, expect, it } from "vitest";
import { urgencyOf, type RotationStepView } from "../shared/messages";
import { foreignSlotsText, gasCapLines, pendingCheckText, PROPOSE_BLOCKED_NOTICE, rotationUrgency, FOREIGN_ACK_EXPLAINER, FOREIGN_ACK_CHECK, fundsNotice, LOOKALIKE_WARNING, pendingSendsSummary, RELEASE_WARNING, releasedToast, stepHints, stepTitle, stepTone, WATCH_RESTART_HINT, leafHomeSummary, reservedLeafCount } from "./copy";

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
    expect(RELEASE_WARNING).toMatch(/only when the chain proves/);
    expect(RELEASE_WARNING).toMatch(/nothing is released/);
    expect(RELEASE_WARNING).toMatch(/stays used/);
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

describe("R5 follow-up wording", () => {
  it("lists foreign key slots in order", () => {
    expect(foreignSlotsText([700])).toBe("key slot 700");
    expect(foreignSlotsText([9, 3, 1008])).toBe("key slots 3, 9 and 1008");
  });

  it("rotation urgency: soon from key 900, ROTATE NOW from 960", () => {
    expect(urgencyOf({ warn: false, urgent: false })).toBe("none");
    expect(urgencyOf({ warn: true, urgent: false })).toBe("soon");
    expect(urgencyOf({ warn: true, urgent: true })).toBe("now");
    expect(rotationUrgency("none")).toBeNull();
    expect(rotationUrgency("soon")).toEqual({ title: "Rotate soon", tone: "warn" });
    expect(rotationUrgency("now")).toEqual({ title: "ROTATE NOW", tone: "danger" });
  });

  it("B-08 wording says all 8 proposal slots are used", () => {
    expect(PROPOSE_BLOCKED_NOTICE).toMatch(/All 8 proposal slots/);
  });

  it("gas caps: gwei, the cap source, and whether today's fee fits", () => {
    const base = { rotationCapWei: "50000000000000000", cancelMaxFeePerGasWei: "100000000000", proposeMaxFeePerGasWei: "40000000000", onChainRotationCap: true };
    const a = gasCapLines({ ...base, currentGasPriceWei: "60000000000" });
    expect(a.cap).toBe("0.05 QMS");
    expect(a.cancel).toBe("100 gwei");
    expect(a.propose).toBe("40 gwei");
    expect(a.now).toBe("60 gwei");
    expect(a.cancelFits).toBe(true);
    expect(a.proposeFits).toBe(false);
    const b = gasCapLines({ ...base, onChainRotationCap: false, currentGasPriceWei: null });
    expect(b.cap).toMatch(/normal fee cap/);
    expect(b.now).toBeNull();
    expect(b.cancelFits).toBeNull();
  });

  it("pending check summary", () => {
    const c = { at: null, cleared: 0, held: 0, foreign: false, unattributed: false, incomplete: false };
    expect(pendingCheckText(c)).toMatch(/^When you unlocked, .*no send was released\.$/);
    expect(pendingCheckText({ ...c, cleared: 2, held: 1 })).toMatch(/2 sends that can no longer land were released, 1 still reserved\./);
    expect(pendingCheckText({ ...c, cleared: 1, foreign: true })).toMatch(/security review/);
    expect(pendingCheckText({ ...c, unattributed: true })).toMatch(/check your activity/);
    expect(pendingCheckText({ ...c, incomplete: true })).toMatch(/tries again/);
  });

  it("describes ordinary signatures left and the reserved rotation keys", () => {
    expect(reservedLeafCount(1024)).toBe(16);
    expect(leafHomeSummary({ remaining: 1008, total: 1024 })).toBe("1008 ordinary signatures left. 16 reserved for key rotation and cancellation.");
    expect(leafHomeSummary({ remaining: 998, total: 1024 })).toContain("998 ordinary signatures left");
  });

  it("public copy has no dev details", () => {
    const all = [PROPOSE_BLOCKED_NOTICE, FOREIGN_ACK_EXPLAINER, FOREIGN_ACK_CHECK, pendingCheckText({ at: 0, cleared: 1, held: 1, foreign: true, unattributed: true, incomplete: true })].join(" ");
    expect(all).not.toMatch(/\.env|[A-Z]:\\|\/Users\/|acknowledgeForeignLeaves|reconcile|localhost|wallet-core/i);
  });
});
