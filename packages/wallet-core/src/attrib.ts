import type { LandedUserOp } from "./chain.ts";

/**
 * R5: who used a leaf of the chain-trusted key.
 * ours: the only UserOp that landed on it carries exactly the userOpHash this wallet bound.
 * foreign: complete evidence that someone else used it: this wallet never bound the leaf (read from the EntryPoint
 *   nonce, with readable local leaf records), or a UserOp with a different userOpHash landed on it.
 * unverified: the evidence is incomplete (logs unreadable, a used nonce with no UserOperationEvent, unreadable local
 *   leaf records). Never treated as safe, never raised as a key compromise.
 */
export type LeafOwner = "ours" | "foreign" | "unverified";

export interface AttributionInput {
  epoch: number;
  /** Leaves of that key whose EntryPoint nonce is used. */
  usedOnChain: number[];
  /** leaf -> userOpHash (hex, no 0x) this wallet bound; null when the local leaf records could not be read. */
  signed: Record<number, string> | null;
  /** Every UserOperationEvent of the account, complete, or null when they could not be read. */
  landed: LandedUserOp[] | null;
  /** Why landed is null (shown in the warning). */
  landedError?: string;
  /** PQAccountV2.leavesUsed of the same key: must equal usedOnChain.length when the reads are consistent. */
  leavesUsed?: number;
  /** usedOnChain is only some of the used leaves (e.g. stored ops): skip the whole-key consistency checks. */
  subset?: boolean;
}

export interface Attribution {
  ours: number[]; foreign: number[]; unverified: number[];
  /** Every read was complete and consistent, and no leaf is unverified. */
  complete: boolean;
  /** Plain-words reasons the evidence is incomplete (empty when complete). */
  gaps: string[];
}

/** leaf -> userOpHashes (hex, no 0x) of the UserOps that landed on it in this epoch. */
export function landedByLeaf(landed: { userOpHash: string; nonce: bigint }[], epoch: number): Map<number, Set<string>> {
  const out = new Map<number, Set<string>>();
  for (const e of landed) {
    if (e.nonce >> 96n !== BigInt(epoch)) continue;
    const q = Number((e.nonce >> 64n) & 0xffffffffn);
    const set = out.get(q) ?? new Set<string>();
    set.add(e.userOpHash.toLowerCase().replace(/^0x/, ""));
    out.set(q, set);
  }
  return out;
}

const HASH = /^[0-9a-f]{64}$/;
const sorted = (s: Iterable<number>) => [...s].sort((x, y) => x - y);

export function attributeLeaves(i: AttributionInput): Attribution {
  const ours = new Set<number>(), foreign = new Set<number>(), unverified = new Set<number>();
  const gaps: string[] = [];
  const used = new Set(i.usedOnChain);
  const byLeaf = i.landed ? landedByLeaf(i.landed, i.epoch) : null;
  if (!i.signed) gaps.push("this wallet's own key-slot records could not be read");
  if (!byLeaf) gaps.push("the chain's transaction logs could not be read" + (i.landedError ? " (" + i.landedError + ")" : ""));
  for (const q of sorted(used)) {
    const bound = i.signed ? i.signed[q] : undefined;
    const set = byLeaf?.get(q);
    if (i.signed && bound === undefined) { foreign.add(q); continue; }
    if (set && bound !== undefined && [...set].some((h) => h !== bound)) { foreign.add(q); continue; }
    if (!i.signed || !byLeaf) { unverified.add(q); continue; }
    if (!set || set.size === 0 || bound === undefined || !HASH.test(bound)) { unverified.add(q); continue; }
    ours.add(q);
  }
  if (byLeaf && !i.subset) {
    const missing = sorted(unverified).filter((q) => !byLeaf.has(q));
    if (missing.length) gaps.push("no transaction log was found for used key slot " + missing.join(", ") + " (the RPC may have returned incomplete logs)");
    const ghost = sorted(byLeaf.keys()).filter((q) => !used.has(q));
    if (ghost.length) gaps.push("logs show key slot " + ghost.join(", ") + " used, but the chain's slot counter does not (reads disagree)");
  }
  if (byLeaf && i.subset) {
    const missing = sorted(unverified).filter((q) => !byLeaf.has(q));
    if (missing.length) gaps.push("no transaction log was found for used key slot " + missing.join(", ") + " (the RPC may have returned incomplete logs)");
  }
  if (!i.subset && i.leavesUsed !== undefined && i.leavesUsed !== used.size) {
    gaps.push("the account's on-chain counter shows " + i.leavesUsed + " key uses but the scan found " + used.size);
  }
  return { ours: sorted(ours), foreign: sorted(foreign), unverified: sorted(unverified), complete: gaps.length === 0 && unverified.size === 0, gaps };
}

/** Distinct, plain-words warnings: a key-compromise alert only for foreign, a softer one for unverified. */
export function attributionWarnings(a: Pick<Attribution, "foreign" | "unverified" | "gaps">): string[] {
  const out: string[] = [];
  if (a.foreign.length) {
    out.push("Someone else may hold your key: key slot " + a.foreign.join(", ") + " was used by a transaction this wallet did not sign. Rotate the key and move funds.");
  }
  if (a.unverified.length) {
    out.push("Couldn't verify who used key slot " + a.unverified.join(", ") + (a.gaps.length ? " (" + a.gaps.join("; ") + ")" : "")
      + ". This is not proof of a problem, but it is not confirmed safe either. Check again later or add another RPC.");
  } else if (a.gaps.length) {
    out.push("The key-use check was incomplete: " + a.gaps.join("; ") + ". Check again later or add another RPC.");
  }
  return out;
}
