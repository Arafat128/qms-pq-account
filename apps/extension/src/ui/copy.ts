// User-facing wording that depends on state, kept pure so it is unit tested.
import type { ReviewView, RotationStepView } from "../shared/messages";

export function stepTone(s: RotationStepView): "ok" | "info" | "warn" | "danger" {
  if (s.phase === "finalize-failed") return "danger";
  if (s.phase === "half-pending" || s.phase === "finalize-pending" || s.phase === "propose-pending") return "warn";
  if (s.phase === "propose-cleared" || s.phase === "cancelled-but-repending") return "danger";
  if (s.phase === "proposed" && s.executeAfter === null) return "warn";
  return s.pending ? "info" : "ok";
}

export function stepTitle(s: RotationStepView): string {
  if (s.phase === "finalize-failed") return "New key not activated";
  if (s.phase === "half-pending") return "Proposal recorded, delay not started";
  if (s.phase === "finalize-pending") return "Activation submitted, not confirmed";
  if (s.phase === "propose-pending") return "Proposal submitted, not confirmed";
  if (s.phase === "propose-cleared") return "Rotation not proposed";
  if (s.phase === "cancelled-but-repending") return "Cancelled, but a rotation is pending again";
  if (s.pending) return s.phase === "finalized" ? "Activation submitted" : s.phase === "cancelled" ? "Cancel submitted" : "Proposal submitted";
  if (s.phase === "proposed") return s.executeAfter === null ? "Proposal not confirmed" : "Rotation proposed";
  return s.phase === "cancelled" ? "Rotation cancelled" : "New key active";
}

/** Extra sentences after the step message. */
export function stepHints(s: RotationStepView): string[] {
  const out: string[] = [];
  if (s.phase === "half-pending") out.push("The security delay didn't start. Cancel it, then start the rotation again.");
  if (s.phase === "finalized" && !s.pending) out.push("Make a fresh backup now.");
  if (s.pending) out.push("Submitted; not included yet. Check again in a minute.");
  return out;
}

export function fundsNotice(r: Pick<ReviewView, "insufficient" | "fundsProblem" | "pendingHeldWei">): { title: string; body: string } | null {
  if (!r.insufficient) return null;
  if (r.fundsProblem === "unavailable") return { title: "Balance unavailable", body: "Couldn't read this account's balance from the network, so nothing will be signed. Try again in a moment." };
  const pending = BigInt(r.pendingHeldWei) > 0n;
  return {
    title: "Insufficient balance",
    body: "Your balance doesn't cover the amount plus the maximum network fee" + (pending ? " and your sends that are still pending" : "") + "."
      + (pending ? " If an earlier send can no longer be included, you can release it in Settings." : ""),
  };
}

export const pendingSendsSummary = (n: number) =>
  (n === 1 ? "1 earlier send has" : n + " earlier sends have") + " no confirmation yet. Their maximum cost stays reserved from your balance until they land or can no longer land.";

export const RELEASE_WARNING = "The wallet releases a pending send only when the chain proves it can no longer go through. If it could still go through, nothing is released. The one-time key it used stays used either way.";

export const releasedToast = (n: number) => (n === 0 ? "No pending sends to release" : n === 1 ? "Released 1 pending send" : "Released " + n + " pending sends");

export const LOOKALIKE_WARNING = "This address looks a lot like one you've used before, but it isn't the same. This is how address-poisoning scams work. Copy the address again from a trusted source.";

export const WATCH_RESTART_HINT = "Keeps the security watch running after you restart the browser, even while the wallet is locked. Your account addresses (public, never keys or labels) are saved on this device for that.";

export const NETWORK_EXTRAS_HINT = "Backup RPCs are used to check your account's transaction history when the main RPC fails. Extra bundlers receive your already signed transaction, unchanged, if the main one fails or refuses it, so no new one-time key is used. Every URL must use https (http only for this computer) and be on QMS Testnet 2. Adding at least one backup RPC also lets the wallet compare its sources: if they disagree about your account's key use, sends pause until they match.";

/** "key slot 5", "key slots 5 and 9", "key slots 5, 6 and 9" (the leaf numbers the chain shows). */
export function foreignSlotsText(slots: number[]): string {
  const s = [...slots].sort((a, b) => a - b).map(String);
  if (s.length <= 1) return "key slot " + (s[0] ?? "");
  return "key slots " + s.slice(0, -1).join(", ") + " and " + s[s.length - 1];
}

export const FOREIGN_ACK_EXPLAINER = "Only if you restored this wallet's backup on another device and signed there after your last backup here. Stop using that device and wipe the wallet from it first: two devices signing with the same key can reuse a one-time key. If you can't explain every key use listed above, don't confirm. Rotate to a new key instead.";

export const FOREIGN_ACK_CHECK = "I recognise every key use listed above as my own, and I've stopped using and wiped the other device.";

/** Rotation status words by how many one-time keys are used: from 900 rotate soon, from 960 rotate now. */
export function rotationUrgency(u: "none" | "soon" | "now"): { title: string; tone: "warn" | "danger" } | null {
  if (u === "now") return { title: "ROTATE NOW", tone: "danger" };
  if (u === "soon") return { title: "Rotate soon", tone: "warn" };
  return null;
}

export const PROPOSE_BLOCKED_NOTICE = "All 8 proposal slots of this key are used on chain, so this key can no longer propose a new rotation. It can still cancel a pending key change. If you didn't use them, your key may be in use elsewhere: move your funds to a new account from a clean device.";

/** Gas caps for the rotation screen, in gwei, with whether a cancel / a proposal fits at today's network fee. */
export function gasCapLines(c: { rotationCapWei: string; cancelMaxFeePerGasWei: string; proposeMaxFeePerGasWei: string; onChainRotationCap: boolean; currentGasPriceWei: string | null }) {
  const gwei = (w: string) => formatGwei(BigInt(w));
  const now = c.currentGasPriceWei === null ? null : BigInt(c.currentGasPriceWei);
  return {
    cap: formatQms(BigInt(c.rotationCapWei)) + " QMS" + (c.onChainRotationCap ? "" : " (this account's normal fee cap)"),
    cancel: gwei(c.cancelMaxFeePerGasWei) + " gwei",
    propose: gwei(c.proposeMaxFeePerGasWei) + " gwei",
    now: now === null ? null : formatGwei(now) + " gwei",
    cancelFits: now === null ? null : now <= BigInt(c.cancelMaxFeePerGasWei),
    proposeFits: now === null ? null : now <= BigInt(c.proposeMaxFeePerGasWei),
  };
}

function formatGwei(wei: bigint): string {
  const whole = wei / 1_000_000_000n, frac = ((wei % 1_000_000_000n) * 1000n) / 1_000_000_000n;
  return whole.toString() + (frac > 0n ? "." + frac.toString().padStart(3, "0").replace(/0+$/, "") : "");
}
function formatQms(wei: bigint): string {
  const base = 10n ** 18n, whole = wei / base, frac = ((wei % base) * 10_000n) / base;
  return whole.toString() + (frac > 0n ? "." + frac.toString().padStart(4, "0").replace(/0+$/, "") : "");
}

/** The last automatic pending-send check, in plain words. */
export function pendingCheckText(c: { at: number | null; cleared: number; held: number; foreign: boolean; unattributed: boolean; incomplete: boolean }): string {
  const when = c.at === null ? "When you unlocked" : "At " + new Date(c.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const cleared = c.cleared === 0 ? "no send was released" : c.cleared === 1 ? "1 send that can no longer land was released" : c.cleared + " sends that can no longer land were released";
  return when + ", the wallet checked your pending sends against the network: " + cleared + (c.held > 0 ? ", " + c.held + " still reserved" : "") + "." +
    (c.foreign ? " A released send's key slot was used by a transaction this wallet didn't sign: open the security review." : "") +
    (c.unattributed ? " The network couldn't show which transaction used a released send's key slot: check your activity." : "") +
    (c.incomplete ? " Some couldn't be checked this time; it tries again every few minutes." : "");
}


/** After a restore or "Recover from chain": plain words for skipped keys and held-back proposal slots. */
export function recoveryLines(r: { skippedLeaves: number; blockedProposeLeaves: number[]; blockedCancelLeaves: number[] }): string[] {
  const out: string[] = [];
  if (r.skippedLeaves > 0) out.push("Skipped " + r.skippedLeaves + " one-time key" + (r.skippedLeaves === 1 ? "" : "s") + " for safety after restore.");
  if (r.blockedProposeLeaves.length) out.push(r.blockedProposeLeaves.length + " proposal slot" + (r.blockedProposeLeaves.length === 1 ? " is" : "s are") + " held back on this device, because nothing proves they were never signed before. They're used only when no other proposal slot is free, so you can still rotate your key.");
  if (out.length || r.blockedProposeLeaves.length) out.push(RESTORE_ROTATION_TEXT);
  return out;
}

/** Ordinary LMS leaves available for sends. The rest of the 1,024-leaf key is reserved for rotation. */
export const ORDINARY_LEAF_LIMIT = 1008;

export function reservedLeafCount(total: number): number {
  return Math.max(0, total - ORDINARY_LEAF_LIMIT);
}

/** Home signing-key copy: remaining is ordinary leaves, not unused leaves out of 1,024. */
export function leafHomeSummary(leaf: { remaining: number; total: number }): string {
  return `${leaf.remaining} ordinary signatures left. ${reservedLeafCount(leaf.total)} reserved for key rotation and cancellation.`;
}

/** After a restore or "Recover from chain". */
export const RESTORE_ROTATION_TEXT = "You can still rotate your key and cancel a pending key change from this device.";
export const BACKUP_RPC_NUDGE = "Recommended: add at least one backup RPC. It lets the wallet compare its network sources, and sends pause if they disagree about your account's key use.";

export const FEE_CHANGED_EXPLAINER = "The network fee rose above what the earlier signed step pays, and the network didn't take it. Nothing new was signed. You can wait and try again later, or sign a new one, which uses another one-time key. The earlier one may still land.";
export const LEAF_STATE_EXPLAINER = "This wallet's record of which one-time keys it used is damaged or missing. Rebuild it from this device's stored signed transactions and the chain before signing again. Recovering never signs anything.";
export const RPC_DISAGREE_TEXT = "Your network sources disagree, so sends are paused until they match.";
