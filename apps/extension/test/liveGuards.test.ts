import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertRunFolderOutsideRepo, isInside, nextMarker, resumeDecision, rollbackCheck } from "../e2e/liveGuards.mjs";

const A = "0x" + "a".repeat(40);

describe("C-01 run folder location", () => {
  const repo = resolve("/repo/qms");
  it("detects folders inside the repository", () => {
    expect(isInside(resolve("/repo/qms/apps/extension/e2e/live-run"), repo)).toBe(true);
    expect(isInside(repo, repo)).toBe(true);
    expect(isInside(resolve("/repo/qms-live"), repo)).toBe(false);
    expect(isInside(resolve("/elsewhere/run"), repo)).toBe(false);
  });
  it("refuses a run folder inside the repository", () => {
    expect(() => assertRunFolderOutsideRepo(resolve("/repo/qms/run"), repo)).toThrow(/outside the repository/);
    expect(() => assertRunFolderOutsideRepo(resolve("/elsewhere/run"), repo)).not.toThrow();
  });
  it("live.mjs exits before creating a run folder inside the repository", () => {
    const inside = resolve(__dirname, "../e2e/zz-test-run-folder");
    let err = "";
    try { execFileSync(process.execPath, [resolve(__dirname, "../e2e/live.mjs"), inside, A, "0.001"], { stdio: "pipe" }); }
    catch (e: any) { err = String(e.stderr); }
    expect(err).toMatch(/outside the repository/);
    expect(existsSync(inside)).toBe(false);
  });
  it.skipIf(process.platform !== "win32")("icacls can restrict a file to the current user", () => {
    const d = mkdtempSync(join(tmpdir(), "qms-acl-"));
    try {
      const f = join(d, "secrets.json");
      execFileSync(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1], '{}')", f]);
      execFileSync("icacls", [f, "/inheritance:r", "/grant:r", process.env.USERNAME + ":F"], { stdio: "ignore" });
      const acl = execFileSync("icacls", [f], { encoding: "utf8" });
      expect(acl).toContain(process.env.USERNAME!);
      expect(acl).not.toMatch(/BUILTIN\\Users|Everyone/);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe("C-02 resume checks abort", () => {
  const fresh = { deployed: false, leafUsed: 0 };
  const chainFresh = { deployed: false, leavesUsed: 0 };
  const okChecks = [{ name: "same account", ok: true, fatal: true }, { name: "undeployed", ok: true }];
  it("proceeds for a fresh, undeployed wallet", () => {
    expect(resumeDecision({ checks: okChecks, state: fresh, chain: chainFresh }).proceed).toBe(true);
  });
  it("aborts when a pre-check failed", () => {
    const d = resumeDecision({ checks: [...okChecks, { name: "no alerts", ok: false }], state: fresh, chain: chainFresh });
    expect(d.proceed).toBe(false);
  });
  it("refuses to send again when the account is deployed or a leaf was used, unless forced", () => {
    expect(resumeDecision({ checks: okChecks, state: { deployed: true, leafUsed: 1 }, chain: chainFresh }).proceed).toBe(false);
    expect(resumeDecision({ checks: okChecks, state: fresh, chain: { deployed: true, leavesUsed: 1 } }).proceed).toBe(false);
    expect(resumeDecision({ checks: okChecks, state: { deployed: false, leafUsed: 1 }, chain: chainFresh }).proceed).toBe(false);
    const forced = resumeDecision({ checks: [{ name: "same account", ok: true, fatal: true }, { name: "undeployed", ok: false }], state: { deployed: true, leafUsed: 1 }, chain: chainFresh, force: true });
    expect(forced.proceed).toBe(true);
  });
  it("never continues past a failed address check, even with --force", () => {
    expect(resumeDecision({ checks: [{ name: "same account", ok: false, fatal: true }], state: fresh, chain: chainFresh, force: true }).proceed).toBe(false);
  });
});

describe("C-03 profile rollback guard", () => {
  it("accepts a current profile", () => {
    expect(rollbackCheck({ address: A, state: { deployed: false, leafUsed: 0 }, chain: { deployed: false, leavesUsed: 0 }, marker: { address: A, maxLeafUsed: 0, sendStarted: false } }).ok).toBe(true);
  });
  it("refuses when the chain shows deployment or leaf use the profile does not", () => {
    expect(rollbackCheck({ address: A, state: { deployed: false, leafUsed: 0 }, chain: { deployed: true, leavesUsed: 1 }, marker: { address: A, maxLeafUsed: 0 } }).ok).toBe(false);
  });
  it("refuses a profile rolled back to before a signed-but-unincluded send (marker outside the profile)", () => {
    const marker = nextMarker(nextMarker(null, { address: A }), { address: A, sendStarted: true });
    const r = rollbackCheck({ address: A, state: { deployed: false, leafUsed: 0 }, chain: { deployed: false, leavesUsed: 0 }, marker });
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/send was started/);
  });
  it("refuses a profile behind the marker's leaf counter, a foreign marker, or a missing marker", () => {
    expect(rollbackCheck({ address: A, state: { deployed: true, leafUsed: 0 }, chain: { deployed: true, leavesUsed: 0 }, marker: { address: A, maxLeafUsed: 2 } }).ok).toBe(false);
    expect(rollbackCheck({ address: A, state: { deployed: false, leafUsed: 0 }, chain: { deployed: false, leavesUsed: 0 }, marker: { address: "0x" + "b".repeat(40), maxLeafUsed: 0 } }).ok).toBe(false);
    expect(rollbackCheck({ address: A, state: { deployed: false, leafUsed: 0 }, chain: { deployed: false, leavesUsed: 0 }, marker: null }).ok).toBe(false);
  });
  it("marker counters only move forward", () => {
    const m = nextMarker(nextMarker(null, { address: A, leafUsed: 3 }), { leafUsed: 1 });
    expect(m.maxLeafUsed).toBe(3);
  });
});