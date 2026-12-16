// Review-time funds verdict from the core's prefund check (wallet-core estimate().prefund), by error code only.
//
// INSUFFICIENT_FUNDS: the balance (plus deposit) is provably too low. PREFUND_UNAVAILABLE, or any other code: the
// balance could not be read, so the review shows "Balance unavailable". Nothing is signed in either case.
export type FundsProblem = "insufficient" | "unavailable" | null;
type Prefund = { ok: true } | { ok: false; code: string; message?: string };

export function classifyPrefund(p: Prefund): FundsProblem {
  if (p.ok) return null;
  return p.code === "INSUFFICIENT_FUNDS" ? "insufficient" : "unavailable";
}
