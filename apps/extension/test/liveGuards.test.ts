import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { aclIsOwnerOnly, anchorOf, anchorPath, assertRunFolderOutsideRepo, icaclsArgs, isInside, nextMarker, parseSid, resumeDecision, rollbackCheck } from "../e2e/liveGuards.mjs";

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

describe("RECHECK4 live.mjs: run folder location uses real paths", () => {
  it("treats a child folder whose name starts with '..' as inside the repository", () => {
    const repo = resolve("/repo/qms");
    expect(isInside(resolve("/repo/qms/..live-run"), repo)).toBe(true);
    expect(isInside(resolve("/repo/qms/..live-run/profile"), repo)).toBe(true);
    expect(() => assertRunFolderOutsideRepo(resolve("/repo/qms/..cache"), repo)).toThrow(/outside the repository/);
    expect(isInside(resolve("/repo/..qms-live"), repo)).toBe(false);
  });
  it("follows a link or junction that points into the repository", () => {
    const base = mkdtempSync(join(tmpdir(), "qms-link-"));
    try {
      const repo = join(base, "repo"); const inside = join(repo, "runs"); const outside = join(base, "outside");
      mkdirSync(inside, { recursive: true }); mkdirSync(outside);
      const link = join(outside, "link");
      symlinkSync(inside, link, process.platform === "win32" ? "junction" : "dir");
      expect(isInside(link, repo)).toBe(true);
      expect(isInside(join(link, "new-run"), repo)).toBe(true);
      expect(() => assertRunFolderOutsideRepo(join(link, "new-run"), repo)).toThrow(/outside the repository/);
      expect(isInside(join(outside, "run"), repo)).toBe(false);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform !== "win32")("compares Windows paths case-insensitively after resolving", () => {
    expect(isInside(resolve("C:/Repo/QMS/..Live"), resolve("c:/repo/qms"), "win32")).toBe(true);
  });
});

describe("RECHECK4 live.mjs: run marker bound to an anchor outside the run folder", () => {
  const fresh = { deployed: false, leafUsed: 0 };
  const chainFresh = { deployed: false, leavesUsed: 0 };
  it("accepts a marker that matches the latest anchor", () => {
    const m = nextMarker(null, { address: A, anchorId: "id-1" });
    expect(rollbackCheck({ address: A, state: fresh, chain: chainFresh, marker: m, anchor: anchorOf(m) }).ok).toBe(true);
  });
  it("refuses a run folder and marker copied back from before the send (anchor kept the later state)", () => {
    const before = nextMarker(null, { address: A, anchorId: "id-1" });
    const after = nextMarker(before, { address: A, sendStarted: true });
    const r = rollbackCheck({ address: A, state: fresh, chain: chainFresh, marker: before, anchor: anchorOf(after) });
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/not the latest|run anchor/);
  });
  it("refuses a missing anchor and a marker from another run", () => {
    const m = nextMarker(null, { address: A, anchorId: "id-1" });
    expect(rollbackCheck({ address: A, state: fresh, chain: chainFresh, marker: m, anchor: null }).ok).toBe(false);
    expect(rollbackCheck({ address: A, state: fresh, chain: chainFresh, marker: m, anchor: anchorOf({ ...m, anchorId: "id-2" }) }).ok).toBe(false);
  });
  it("sequence numbers only increase and the anchor path is outside the run folder's parent", () => {
    const m1 = nextMarker(null, { address: A }); const m2 = nextMarker(m1, { leafUsed: 1 });
    expect([m1.seq, m2.seq]).toEqual([1, 2]);
    const live = resolve("/home/u/runs/live1");
    const ap = anchorPath(live, resolve("/home/u/state/anchors"), "linux");
    expect(isInside(ap, resolve("/home/u/runs"))).toBe(false);
    expect(anchorPath(live, resolve("/home/u/state/anchors"), "linux")).toBe(ap);
  });
});

describe("RECHECK4 live.mjs: Windows owner-only ACL", () => {
  it("builds icacls arguments by SID and rejects a bad SID", () => {
    expect(icaclsArgs("C:\\x", "S-1-5-21-1-2-3-1001", true)).toEqual(["C:\\x", "/inheritance:r", "/grant:r", "*S-1-5-21-1-2-3-1001:(OI)(CI)F"]);
    expect(() => icaclsArgs("C:\\x", "User")).toThrow(/SID/);
    expect(parseSid('"arafat\\user","S-1-5-21-1-2-3-1001"')).toBe("S-1-5-21-1-2-3-1001");
  });
  it.skipIf(process.platform !== "win32")("restricts a real file and folder to the current user on Windows", () => {
    const d = mkdtempSync(join(tmpdir(), "qms-acl-"));
    try {
      const f = join(d, "secrets.json");
      writeFileSync(f, "{}");
      const sid = parseSid(execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }));
      const user = execFileSync("whoami", [], { encoding: "utf8" }).trim();
      const allowed = [user, "NT AUTHORITY\\SYSTEM", "BUILTIN\\Administrators"];
      execFileSync("icacls", icaclsArgs(d, sid, true), { stdio: "ignore" });
      execFileSync("icacls", icaclsArgs(f, sid, false), { stdio: "ignore" });
      for (const p of [d, f]) {
        const res = aclIsOwnerOnly(execFileSync("icacls", [p], { encoding: "utf8" }), p, allowed);
        expect(res.bad).toEqual([]);
        expect(res.ok).toBe(true);
      }
      const child = join(d, "inherited.json");
      writeFileSync(child, "{}");
      const inh = aclIsOwnerOnly(execFileSync("icacls", [child], { encoding: "utf8" }), child, allowed);
      expect(inh.ok).toBe(true);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});
