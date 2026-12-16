import type { Hex } from "viem";
import { TOTAL_LEAVES } from "./constants.ts";
import { decodeOp, encodeOp } from "./rotops.ts";
import { STORAGE_KEYS, type StorageAdapter } from "./storage.ts";
import type { UserOperationV07 } from "./userop.ts";

/**
 * R5: every signed ordinary UserOp is kept until it settles, so a censored or dropped op can be handed again, byte for
 * byte, to another bundler or self-bundled (resendPending) instead of the owner signing a new op on a fresh leaf.
 * Holds no secret: the op and its one-time signature are public once broadcast. Integrity is checked on use (the hash
 * must equal the leaf's MAC-protected binding and the signature must verify), so a tampered record is only skipped.
 */
export interface StoredPendingOp { leaf: number; epoch: number; hash: Hex; op: UserOperationV07; at: number }

const key = STORAGE_KEYS.pendingOps;

export async function loadPendingOps(storage: StorageAdapter, root: string): Promise<StoredPendingOp[]> {
  const raw = await storage.get(key(root));
  if (!raw) return [];
  let rec: unknown;
  try { rec = JSON.parse(raw); } catch { return []; }
  return pendingOpsFromJson((rec as { v?: unknown; ops?: unknown })?.v === 1 ? (rec as { ops?: unknown }).ops : null);
}

/** Entries that fail validation are skipped (the same rule as reading local storage). */
export function pendingOpsFromJson(list: unknown): StoredPendingOp[] {
  if (!Array.isArray(list)) return [];
  const out: StoredPendingOp[] = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const { leaf, epoch, hash, at } = e as Record<string, unknown>;
    if (!Number.isInteger(leaf) || (leaf as number) < 0 || (leaf as number) >= TOTAL_LEAVES) continue;
    if (!Number.isInteger(epoch) || (epoch as number) < 0 || typeof at !== "number") continue;
    if (typeof hash !== "string" || !/^0x[0-9a-f]{64}$/.test(hash)) continue;
    const op = decodeOp((e as { op?: unknown }).op);
    if (!op) continue;
    out.push({ leaf: leaf as number, epoch: epoch as number, hash: hash as Hex, op, at });
  }
  return out;
}

export const pendingOpsToJson = (ops: StoredPendingOp[]): unknown[] =>
  ops.map((o) => ({ leaf: o.leaf, epoch: o.epoch, hash: o.hash, at: o.at, op: encodeOp(o.op) }));

async function save(storage: StorageAdapter, root: string, ops: StoredPendingOp[]): Promise<void> {
  if (!ops.length) { await storage.remove(key(root)); return; }
  await storage.set(key(root), JSON.stringify({ v: 1, ops: pendingOpsToJson(ops) }));
}

/**
 * R5 integration (backup restore): adds the backup's stored ops whose hash is the leaf's binding in the merged journal
 * (signed: leaf -> userOpHash hex, no 0x). Any other entry could never be resent. Existing entries are kept.
 */
export async function mergeStoredPendingOps(storage: StorageAdapter, root: string, theirs: StoredPendingOp[], signed: Record<number, string>): Promise<void> {
  const mine = await loadPendingOps(storage, root);
  const add = theirs.filter((o) => signed[o.leaf] === o.hash.slice(2) && !mine.some((m) => m.hash === o.hash));
  if (add.length) await save(storage, root, [...mine, ...add]);
}

export async function putPendingOp(storage: StorageAdapter, root: string, o: StoredPendingOp): Promise<void> {
  const all = (await loadPendingOps(storage, root)).filter((x) => x.hash !== o.hash);
  await save(storage, root, [...all, o]);
}

export async function deletePendingOp(storage: StorageAdapter, root: string, hashes: Hex[]): Promise<void> {
  const all = await loadPendingOps(storage, root);
  const left = all.filter((x) => !hashes.includes(x.hash));
  if (left.length !== all.length) await save(storage, root, left);
}
