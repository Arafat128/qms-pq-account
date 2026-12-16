// B-01/B-02: the per-leaf record of what this wallet signed, read from the core's own write-ahead leaf records.
//
// The core keeps two MAC-authenticated copies per key ("qms-pq/leaf/<root>/a" and "/b") in its storage, which the
// extension namespaces with "core:". Each record maps every leaf the wallet bound to the UserOp hash it signed.
// A leaf is bound durably BEFORE the signature exists, so any op of ours that can land is already in this set.
// The records hold leaf indices and hashes only (no key material) and are readable while the wallet is locked.
//
// Core API note: if wallet-core later exposes a read-only getSignedLeaves(accountId) (optionally with "foreign leaf"
// info), replace readSignedLeaves() with that call; the watch only consumes SignedLeaves.
import type { SignedLeaves } from "./watch";

const PREFIX = "core:qms-pq/leaf/";
const ROOT_RE = /^0x[0-9a-fA-F]{64}$/;

interface LeafRec { root?: unknown; epoch?: unknown; signed?: unknown }

function parseRec(v: unknown): LeafRec | null {
  if (typeof v !== "string") return null;
  try {
    const r = JSON.parse(v) as LeafRec;
    return r && typeof r === "object" && r.signed && typeof r.signed === "object" ? r : null;
  } catch { return null; }
}

/** Pure: union the signed leaf indices of the copies that belong to this root. */
export function signedFromRecords(root: string, copies: unknown[]): SignedLeaves {
  const want = root.toLowerCase().replace(/^0x/, "");
  const leaves = new Set<number>();
  const hashes: Record<number, string> = {};
  let epoch: number | null = null, found = 0;
  for (const c of copies) {
    const r = parseRec(c);
    if (!r || typeof r.root !== "string" || r.root.toLowerCase() !== want) continue;
    found++;
    if (typeof r.epoch === "number") epoch = Math.max(epoch ?? 0, r.epoch);
    for (const k of Object.keys(r.signed as Record<string, unknown>)) {
      const q = Number(k);
      if (Number.isInteger(q) && q >= 0 && q < 1024) leaves.add(q);
      // R4-03: keep the userOpHash this wallet bound to the leaf; copies that disagree make it unattributable.
      if (Number.isInteger(q) && q >= 0 && q < 1024) {
        const v = (r.signed as Record<string, unknown>)[k];
        const h = typeof v === "string" ? v.toLowerCase() : "conflict";
        hashes[q] = hashes[q] === undefined || hashes[q] === h ? h : "conflict";
      }
    }
  }
  return { known: found > 0, leaves: [...leaves].sort((a, b) => a - b), epoch, hashes };
}

/** Signed leaves of the key whose root is active on chain. known=false when no readable record exists. */
export async function readSignedLeaves(chainRoot: string | null | undefined): Promise<SignedLeaves> {
  if (!chainRoot || !ROOT_RE.test(chainRoot)) return { known: false, leaves: [], epoch: null };
  const root = chainRoot.slice(2).toLowerCase();
  const keys = [PREFIX + root + "/a", PREFIX + root + "/b"];
  try {
    const got = await chrome.storage.local.get(keys);
    return signedFromRecords(root, keys.map((k) => got[k]));
  } catch {
    return { known: false, leaves: [], epoch: null };
  }
}
