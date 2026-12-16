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

export const RELEASE_WARNING = "Only release them if you're sure they can't be included any more (for example, you checked them on the explorer). If one still lands, a later send can fail on chain and use up a one-time signature.";

export const releasedToast = (n: number) => (n === 0 ? "No pending sends to release" : n === 1 ? "Released 1 pending send" : "Released " + n + " pending sends");

export const LOOKALIKE_WARNING = "This address starts and ends like one you've used before, but the middle is different. This is how address-poisoning scams work. Copy the address again from a trusted source.";

export const WATCH_RESTART_HINT = "Keeps the security watch running after you restart the browser, even while the wallet is locked. Your account addresses (public, never keys or labels) are saved on this device for that.";

export const NETWORK_EXTRAS_HINT = "Backup RPCs are used to check your account's transaction history when the main RPC fails. Extra bundlers receive your already signed transaction, unchanged, if the main one fails or refuses it, so no new one-time key is used. Every URL must use https (http only for this computer) and be on QMS Testnet 2.";
