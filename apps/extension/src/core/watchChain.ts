// The only place the R-01 security watch reads the chain. background/watch.ts only sees the normalised WatchChainState.
//
// Reads go through the core's RpcChainReader, which batches in slices and backs off on rate limits with a deadline,
// and whose accountState() decodes pendingKeyRotation() by its root: a v2_2 proposal recorded during validation has
// executeAfter == 0 ("half-pending") and still counts as pending.
//
// This reader stays separate from WalletCore.getPendingRotation() on purpose: the watch also runs while the wallet is
// locked (alarm checks against the session snapshot), when the core has no session and cannot answer. Whether a
// pending key is ours (isOurs) comes from the core while unlocked; see localAccounts() in background/index.ts.
import { RpcChainReader, TOTAL_LEAVES } from "@qms-pq/wallet-core";
import type { WatchChain, WatchChainState } from "../background/watch";
import type { CoreNetwork } from "./types";

type CoreAccountState = Awaited<ReturnType<RpcChainReader["accountState"]>>;

/** Maps the core's account state plus a leaf scan to the watch's view. null when the account is not deployed. */
export function toWatchState(st: CoreAccountState, used: boolean[], chainTime: number): WatchChainState | null {
  if (!st.deployed) return null;
  const pending = st.pending ? { I: st.pending.I.toLowerCase(), root: st.pending.root.toLowerCase(), executeAfter: st.pending.executeAfter } : null;
  return { deployed: true, epoch: Number(st.epoch), leavesUsed: st.leavesUsed, highestUsed: used.lastIndexOf(true), pending, chainTime };
}

type FetchInit = { method: string; headers: Record<string, string>; body: string };
const readOnlyFetch = (url: string, init: FetchInit) =>
  fetch(url, { ...init, credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000) });

export function createWatchChain(network: () => CoreNetwork): WatchChain {
  let url = "", reader: RpcChainReader | null = null;
  const r = () => { const u = network().rpcUrl; if (!reader || u !== url) { reader = new RpcChainReader(u, readOnlyFetch); url = u; } return reader; };
  return {
    async read(address) {
      const c = r();
      const st = await c.accountState(address as never);
      if (!st.deployed) return null;
      const used = st.leavesUsed > 0 ? await c.leafUsage(address as never, st.epoch, Array.from({ length: TOTAL_LEAVES }, (_, q) => q)) : [];
      return toWatchState(st, used, await c.latestTimestamp());
    },
  };
}
