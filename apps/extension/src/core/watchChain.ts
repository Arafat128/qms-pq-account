// The only place the R-01 security watch talks to the contract. If the account ABI changes (rotation validation,
// reserved-leaf partition, pending semantics), adapt this file; background/watch.ts only sees the normalised WatchChainState.
//
// v2_2 notes: a proposal is recorded during validation (KeyRotationRecorded) and pendingKeyRotation() returns it with
// executeAfter == 0 until the propose call starts the delay ("half-pending"). So a pending rotation is detected by a
// non-zero root, never by executeAfter. Selectors are pinned here so the reader does not depend on core ABI exports.
import { RpcChainReader, TOTAL_LEAVES } from "@qms-pq/wallet-core";
import type { WatchChain, WatchChainState } from "../background/watch";
import type { CoreNetwork } from "./types";

const RATE_LIMITED = /rate limit|too many requests|HTTP 429/i;
const DEADLINE_MS = 90_000;
const PENDING_SELECTOR = "0xa554a4c4"; // pendingKeyRotation()

async function withBackoff<T>(fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + DEADLINE_MS;
  for (let delay = 500; ; delay = Math.min(delay * 2, 8000)) {
    try { return await fn(); } catch (e) {
      if (!RATE_LIMITED.test(String((e as Error)?.message)) || Date.now() + delay > deadline) throw e;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => ({}))) as { result?: T; error?: { message?: string } };
  if (res.status === 429) throw new Error("RPC HTTP 429 rate limit");
  if (body.error) throw new Error("RPC error: " + String(body.error.message ?? "error"));
  if (!res.ok || body.result === undefined) throw new Error("RPC HTTP " + res.status);
  return body.result;
}

/** pendingKeyRotation(): (bytes16 I, bytes32 root, uint48 executeAfter). Pending iff root != 0. */
export function decodePending(hex: string): WatchChainState["pending"] {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]{192}$/.test(hex)) throw new Error("bad pendingKeyRotation reply");
  const I = "0x" + hex.slice(2, 34).toLowerCase();
  const root = "0x" + hex.slice(66, 130).toLowerCase();
  const executeAfter = Number(BigInt("0x" + hex.slice(130, 194)));
  return /^0x0{64}$/.test(root) ? null : { I, root, executeAfter };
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
      const rpcUrl = network().rpcUrl;
      const st = await withBackoff(() => c.accountState(address as never));
      if (!st.deployed) return null;
      const epoch = Number(st.epoch);
      const pending = decodePending(await withBackoff(() => rpc<string>(rpcUrl, "eth_call", [{ to: address, data: PENDING_SELECTOR }, "latest"])));
      let highestUsed = -1;
      if (st.leavesUsed > 0) {
        const leaves = Array.from({ length: TOTAL_LEAVES }, (_, q) => q);
        const used: boolean[] = [];
        for (let i = 0; i < leaves.length; i += 128) used.push(...await withBackoff(() => c.leafUsage(address as never, BigInt(epoch), leaves.slice(i, i + 128))));
        highestUsed = used.lastIndexOf(true);
      }
      const chainTime = await withBackoff(() => c.latestTimestamp());
      return { deployed: true, epoch, leavesUsed: st.leavesUsed, highestUsed, pending, chainTime };
    },
  };
}
