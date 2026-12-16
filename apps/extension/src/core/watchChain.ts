// The only place the R-01 security watch reads the chain. background/watch.ts only sees the normalised WatchChainState.
//
// Reads go through the core's RpcChainReader, which batches in slices and backs off on rate limits with a deadline,
// and whose accountState() decodes pendingKeyRotation() by its root: a v2_2 proposal recorded during validation has
// executeAfter == 0 ("half-pending") and still counts as pending.
//
// B-03: the cheap account-state read (which carries the pending rotation) is separate from the expensive 1,024-nonce
// leaf scan, so a failed scan can no longer hide a foreign rotation.
//
// This reader stays separate from WalletCore.getPendingRotation() on purpose: the watch also runs while the wallet is
// locked (alarm checks against the session snapshot), when the core has no session and cannot answer. Whether a
// pending key is ours (isOurs) comes from the core while unlocked; see localAccounts() in background/index.ts.
import { RpcChainReader, TOTAL_LEAVES } from "@qms-pq/wallet-core";
import type { LandedUserOp } from "@qms-pq/wallet-core";
import type { WatchAccountState, WatchChain, WatchChainState } from "../background/watch";
import type { CoreNetwork } from "./types";

type CoreAccountState = Awaited<ReturnType<RpcChainReader["accountState"]>>;

export function toAccountState(st: CoreAccountState, chainTime: number): WatchAccountState | null {
  if (!st.deployed) return null;
  const pending = st.pending ? { I: st.pending.I.toLowerCase(), root: st.pending.root.toLowerCase(), executeAfter: st.pending.executeAfter } : null;
  return { deployed: true, epoch: Number(st.epoch), leavesUsed: st.leavesUsed, pending, chainTime, root: st.root ? st.root.toLowerCase() : null, keyI: st.I ? st.I.toLowerCase() : null };
}

/** Maps the core's account state plus a leaf scan (boolean per leaf) to the watch's view. null when not deployed. */
export function toWatchState(st: CoreAccountState, used: boolean[], chainTime: number): WatchChainState | null {
  const a = toAccountState(st, chainTime);
  if (!a) return null;
  return { ...a, highestUsed: used.lastIndexOf(true), usedLeaves: used.flatMap((u, q) => (u ? [q] : [])) };
}

export function withLeaves(a: WatchAccountState, usedLeaves: number[] | undefined): WatchChainState {
  return { ...a, highestUsed: usedLeaves && usedLeaves.length ? Math.max(...usedLeaves) : -1, ...(usedLeaves ? { usedLeaves } : {}) };
}

type FetchInit = { method: string; headers: Record<string, string>; body: string };
const readOnlyFetch = (url: string, init: FetchInit) =>
  fetch(url, { ...init, credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000) });

export interface WatchChainExt extends WatchChain {
  /** Whether specific leaves of an epoch are used on chain (small reads, e.g. leaf 1015 for B-08). */
  readLeafUsage(address: string, epoch: number, leaves: number[]): Promise<boolean[]>;
  /** R4-03: included UserOps of the account (EntryPoint UserOperationEvent logs). */
  readLandedUserOps(address: string): Promise<LandedUserOp[]>;
}

/** R4-03 (locked watch): same rule as core getLeafUsage. A used leaf is foreign if this wallet never bound it, or if the
 *  UserOp that landed on it does not carry exactly the userOpHash this wallet bound (hex, no 0x). Fails closed. */
export function foreignByHash(usedLeaves: number[], signed: { leaves: number[]; hashes?: Record<number, string> }, landed: LandedUserOp[], epoch: number): number[] {
  const own = new Set(signed.leaves);
  const byLeaf = new Map<number, Set<string>>();
  for (const e of landed) {
    if (e.nonce >> 96n !== BigInt(epoch)) continue;
    const q = Number((e.nonce >> 64n) & 0xffffffffn);
    const set = byLeaf.get(q) ?? new Set<string>();
    set.add(e.userOpHash.toLowerCase().replace(/^0x/, ""));
    byLeaf.set(q, set);
  }
  return usedLeaves.filter((q) => {
    if (!own.has(q)) return true;
    const l = byLeaf.get(q), bound = signed.hashes?.[q];
    return !l || l.size !== 1 || !bound || !/^[0-9a-f]{64}$/.test(bound) || !l.has(bound);
  }).sort((a, b) => a - b);
}

export function createWatchChain(network: () => CoreNetwork): WatchChainExt {
  let url = "", reader: RpcChainReader | null = null;
  const r = () => { const u = network().rpcUrl; if (!reader || u !== url) { reader = new RpcChainReader(u, readOnlyFetch); url = u; } return reader; };
  const all = Array.from({ length: TOTAL_LEAVES }, (_, q) => q);
  const api: WatchChainExt = {
    async readAccount(address) {
      const c = r();
      const st = await c.accountState(address as never);
      if (!st.deployed) return null;
      const t = await c.latestTimestamp().catch(() => 0);
      return toAccountState(st, t);
    },
    async readLeaves(address, epoch) {
      const used = await r().leafUsage(address as never, BigInt(epoch), all);
      if (used.length !== TOTAL_LEAVES) throw new Error("incomplete leaf usage scan");
      return used.flatMap((u, q) => (u ? [q] : []));
    },
    async readLandedUserOps(address) {
      return r().landedUserOps(address as never);
    },
    async readLeafUsage(address, epoch, leaves) {
      const used = await r().leafUsage(address as never, BigInt(epoch), leaves);
      if (used.length !== leaves.length) throw new Error("incomplete leaf usage reply");
      return used;
    },
    async read(address) {
      const a = await api.readAccount(address);
      if (!a) return null;
      const used = a.leavesUsed > 0 ? await api.readLeaves(address, a.epoch) : [];
      return withLeaves(a, used);
    },
  };
  return api;
}
