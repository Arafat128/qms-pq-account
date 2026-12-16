// Review-time funds verdict from the core's prefund check (wallet-core estimate().prefund).
//
// The core reports both "the balance is too low" and "the network could not be read" as CHAIN; only its message tells
// them apart. Telling a user with enough QMS that they are short (or the reverse) is wrong either way, so anything
// that is not clearly the core's insufficient-funds refusal counts as "unavailable": nothing is signed in both cases.
export type FundsProblem = "insufficient" | "unavailable" | null;
type Prefund = { ok: true } | { ok: false; code: string; message: string };

export function classifyPrefund(p: Prefund): FundsProblem {
  if (p.ok) return null;
  if (p.code === "CHAIN" && /^insufficient funds\b/i.test(p.message)) return "insufficient";
  return "unavailable";
}
