import { describe, expect, it } from "vitest";
import { restoreFailureFollowup } from "./restoreFailure";

describe("R13-02 restore failure follow-up", () => {
  it("says the backup may already have been added only after a TIMEOUT", () => {
    expect(restoreFailureFollowup("TIMEOUT", false)).toMatch(/backup may already have been added/i);
    expect(restoreFailureFollowup("BUSY", false)).toBe("");
    expect(restoreFailureFollowup("BAD_BACKUP", false)).toBe("");
    expect(restoreFailureFollowup("BUSY", false)).not.toMatch(/already have been added/i);
  });

  it("asks the user to unlock when the wallet is locked, without claiming the backup was added", () => {
    expect(restoreFailureFollowup("TIMEOUT", true)).toMatch(/unlock/i);
    expect(restoreFailureFollowup("BUSY", true)).toMatch(/unlock/i);
    expect(restoreFailureFollowup("TIMEOUT", true)).not.toMatch(/already have been added/i);
  });
});
