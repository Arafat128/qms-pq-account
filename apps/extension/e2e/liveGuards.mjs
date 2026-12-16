
// Pure guards for e2e/live.mjs (RECHECK3 C-01, C-02, C-03; RECHECK4 live.mjs notes). File-system reads only where a
// guard must resolve links (realpath); everything else is pure and unit tested directly.
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";

/**
 * Real path of p: links, junctions and 8.3 short names are resolved. For a path that does not exist yet, the nearest
 * existing ancestor is resolved and the missing tail appended.
 */
export function realPath(p) {
  let cur = resolve(p);
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  let real = cur;
  try { real = realpathSync.native(cur); } catch { /* unreadable: compare the resolved path */ }
  return tail.length ? join(real, ...tail) : real;
}

/** True when rel (from path.relative) stays inside the parent: "", or not "..", not starting with ".."+sep, not absolute. */
function staysInside(rel) {
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

/** C-01: true when child is inside (or equal to) parent. Real paths are compared, case-insensitively on Windows. */
export function isInside(child, parent, platform = process.platform) {
  const norm = (p) => (platform === "win32" ? realPath(p).toLowerCase() : realPath(p));
  return staysInside(relative(norm(parent), norm(child)));
}

export function assertRunFolderOutsideRepo(live, repoRoot, platform = process.platform) {
  if (isInside(live, repoRoot, platform)) throw new Error("the run folder must be outside the repository");
}

/**
 * C-02: decide whether a resume may continue to the first send.
 * checks: [{ name, ok, fatal }] recorded by the resume pre-checks.
 * state: { deployed, leafUsed } from the wallet view; chain: { deployed, leavesUsed } read directly from the chain.
 * Any failed check aborts. A deployed account or a used leaf aborts unless force is given.
 */
export function resumeDecision({ checks, state, chain, force = false }) {
  const reasons = [];
  for (const c of checks) if (!c.ok && (c.fatal || !force)) reasons.push("check failed: " + c.name);
  const deployed = state?.deployed === true || chain?.deployed === true;
  const used = (state?.leafUsed ?? 0) > 0 || (chain?.leavesUsed ?? 0) > 0;
  if (deployed && !force) reasons.push("the account is already deployed");
  if (used && !force) reasons.push("a leaf was already used");
  return { proceed: reasons.length === 0, reasons };
}

/**
 * C-03: detect a rolled-back profile by comparing the wallet's local leaf counter and deployment with the chain,
 * and with a run marker kept outside the profile (next to the run folder).
 * marker: { address, maxLeafUsed, sendStarted, anchorId?, seq? } | null
 * anchor: the copy of { anchorId, seq, maxLeafUsed, sendStarted } kept outside the run folder's parent (see anchorPath),
 * or null. When given (anchor !== undefined), the marker must match the latest anchor: a marker copied back together
 * with an older run folder has an older seq or another anchorId and is refused.
 */
export function rollbackCheck({ address, state, chain, marker, anchor }) {
  const reasons = [];
  const local = state?.leafUsed ?? 0;
  const onchain = chain?.leavesUsed ?? 0;
  if (chain?.deployed && state?.deployed === false) reasons.push("the chain shows the account deployed but the profile shows it undeployed");
  if (onchain > local) reasons.push("the chain shows more used leaves (" + onchain + ") than the profile (" + local + ")");
  if (!marker) reasons.push("the run marker next to the run folder is missing, so the profile cannot be checked for a rollback");
  else {
    if (marker.address && address && marker.address.toLowerCase() !== address.toLowerCase()) reasons.push("the run marker belongs to a different account");
    if ((marker.maxLeafUsed ?? 0) > local) reasons.push("the profile's leaf counter (" + local + ") is behind the run marker (" + marker.maxLeafUsed + ")");
    if (marker.sendStarted && local === 0 && !marker.allowUnsent) reasons.push("a send was started in an earlier run, but the profile shows no leaf used");
  }
  if (anchor !== undefined) {
    if (!anchor) reasons.push("the run anchor outside the run folder is missing, so a marker copied back with the run folder cannot be ruled out");
    else if (marker) {
      if (marker.anchorId !== anchor.anchorId) reasons.push("the run marker does not match the run anchor (the run folder or marker was copied from elsewhere)");
      else if ((marker.seq ?? 0) !== (anchor.seq ?? 0)) reasons.push("the run marker is not the latest one (marker " + (marker.seq ?? 0) + ", anchor " + (anchor.seq ?? 0) + "): the run folder was probably restored from an older copy");
      if ((anchor.maxLeafUsed ?? 0) > local) reasons.push("the profile's leaf counter (" + local + ") is behind the run anchor (" + anchor.maxLeafUsed + ")");
      if (anchor.sendStarted && local === 0 && !marker?.allowUnsent) reasons.push("a send was started in an earlier run (run anchor), but the profile shows no leaf used");
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/** Marker update: counters only move forward, and every update gets the next sequence number. */
export function nextMarker(prev, { address, leafUsed = 0, sendStarted = false, anchorId }) {
  return {
    v: 2,
    address: address ?? prev?.address ?? null,
    maxLeafUsed: Math.max(prev?.maxLeafUsed ?? 0, leafUsed ?? 0),
    sendStarted: !!(prev?.sendStarted || sendStarted),
    anchorId: anchorId ?? prev?.anchorId ?? null,
    seq: (prev?.seq ?? 0) + 1,
  };
}

/** The anchor record that mirrors a marker. */
export function anchorOf(marker) {
  return { v: 1, anchorId: marker.anchorId, seq: marker.seq, maxLeafUsed: marker.maxLeafUsed ?? 0, sendStarted: !!marker.sendStarted, address: marker.address ?? null };
}

/**
 * Where the anchor lives: a per-user folder outside the run folder and its parent, named by a hash of the run folder's
 * real path. Copying the run folder's parent (folder + marker) does not copy it.
 */
export function anchorPath(live, baseDir, platform = process.platform) {
  const real = realPath(live);
  const key = createHash("sha256").update(platform === "win32" ? real.toLowerCase() : real).digest("hex").slice(0, 32);
  return join(baseDir, key + ".anchor.json");
}

/** Directory for anchors: per user, outside any run folder. */
export function anchorBaseDir(env = process.env, platform = process.platform, home = "") {
  if (platform === "win32" && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "qms-live-run-anchors");
  if (env.XDG_STATE_HOME) return join(env.XDG_STATE_HOME, "qms-live-run-anchors");
  return join(home, ".local", "state", "qms-live-run-anchors");
}

/**
 * C-01 on Windows: icacls arguments that drop inherited ACEs and grant only this user (by SID, so a renamed or
 * localised account name cannot break it). sid: "S-1-...".
 */
export function icaclsArgs(path, sid, dir = false) {
  if (!/^S-1-[0-9-]+$/.test(sid)) throw new Error("invalid user SID");
  return [path, "/inheritance:r", "/grant:r", "*" + sid + ":" + (dir ? "(OI)(CI)F" : "F")];
}

/** Parse the SID from `whoami /user /fo csv /nh` output. */
export function parseSid(whoamiCsv) {
  const m = /S-1-[0-9]+(?:-[0-9]+)+/.exec(String(whoamiCsv));
  if (!m) throw new Error("could not read the current user SID");
  return m[0];
}

/**
 * Check `icacls <path>` output: every ACE must belong to this user, SYSTEM or Administrators (owner-only apart
 * from the OS administrators). names: account names that mean the current user (e.g. "PC\\user"), plus the SID form.
 */
export function aclIsOwnerOnly(icaclsOutput, path, allowedNames) {
  const text = String(icaclsOutput).replace(path, "");
  const aces = [...text.matchAll(/^\s*(.+?):\(([^)]*)\)(?:\(([^)]*)\))*/gm)].map((m) => m[1].trim());
  const allowed = allowedNames.map((n) => n.toLowerCase());
  const bad = aces.filter((a) => !allowed.includes(a.toLowerCase()));
  return { ok: aces.length > 0 && bad.length === 0, aces, bad };
}
