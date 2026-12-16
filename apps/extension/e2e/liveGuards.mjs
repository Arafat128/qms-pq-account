// Pure guards for e2e/live.mjs (RECHECK3 C-01, C-02, C-03). No I/O here, so they are unit tested directly.
import { isAbsolute, relative, resolve } from "node:path";

/** C-01: true when child is inside (or equal to) parent. Case-insensitive on Windows. */
export function isInside(child, parent, platform = process.platform) {
  const norm = (p) => (platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  const rel = relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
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
 * marker: { address, maxLeafUsed, sendStarted } | null
 */
export function rollbackCheck({ address, state, chain, marker }) {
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
  return { ok: reasons.length === 0, reasons };
}

/** Marker update: counters only move forward. */
export function nextMarker(prev, { address, leafUsed = 0, sendStarted = false }) {
  return {
    v: 1,
    address: address ?? prev?.address ?? null,
    maxLeafUsed: Math.max(prev?.maxLeafUsed ?? 0, leafUsed ?? 0),
    sendStarted: !!(prev?.sendStarted || sendStarted),
  };
}