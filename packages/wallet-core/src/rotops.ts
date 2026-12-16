import { getAddress, isAddress, isHex, type Hex } from "viem";
import { TOTAL_LEAVES } from "./constants.ts";
import { withLock } from "./lock.ts";
import { STORAGE_KEYS, type StorageAdapter } from "./storage.ts";
import type { UserOperationV07 } from "./userop.ts";

/**
 * R4-01 / C7: every signed rotation UserOp (propose, cancel, finalize) is kept so a later call can re-broadcast the
 * identical op (same hash, same signature) while its leaf is still unused on chain, instead of signing a new op on a
 * fresh leaf. Holds no secret: the op and its one-time signature are public once broadcast. Integrity is checked on
 * use (the hash must equal the leaf's MAC-protected binding and the signature must verify), so a tampered record can
 * at worst be skipped, never cause a new signature.
 */
export type RotationOpMode = "propose" | "cancel" | "finalize";
export interface StoredRotationOp { mode: RotationOpMode; leaf: number; epoch: number; hash: Hex; op: UserOperationV07; at: number }

export const rotationOpsKey = STORAGE_KEYS.rotationOps;

const BIG_FIELDS = ["nonce", "callGasLimit", "verificationGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas"] as const;
const MODES: readonly string[] = ["propose", "cancel", "finalize"];

export function encodeOp(op: UserOperationV07): Record<string, string> {
  const out: Record<string, string> = { sender: op.sender, callData: op.callData, signature: op.signature };
  for (const f of BIG_FIELDS) out[f] = op[f].toString();
  if (op.factory) out.factory = op.factory;
  if (op.factoryData) out.factoryData = op.factoryData;
  return out;
}

export function decodeOp(r: unknown): UserOperationV07 | null {
  if (!r || typeof r !== "object") return null;
  const o = r as Record<string, unknown>;
  if (typeof o.sender !== "string" || !isAddress(o.sender, { strict: false })) return null;
  for (const f of ["callData", "signature"] as const) if (typeof o[f] !== "string" || !isHex(o[f], { strict: true })) return null;
  const op: Partial<UserOperationV07> = { sender: getAddress(o.sender), callData: o.callData as Hex, signature: o.signature as Hex };
  for (const f of BIG_FIELDS) {
    const v = o[f];
    if (typeof v !== "string" || !/^[0-9]{1,78}$/.test(v)) return null;
    op[f] = BigInt(v);
  }
  if (o.factory !== undefined || o.factoryData !== undefined) {
    if (typeof o.factory !== "string" || !isAddress(o.factory, { strict: false }) || typeof o.factoryData !== "string" || !isHex(o.factoryData, { strict: true })) return null;
    op.factory = getAddress(o.factory);
    op.factoryData = o.factoryData as Hex;
  }
  return op as UserOperationV07;
}

/** Valid stored ops of one key; malformed entries are dropped. */
export async function loadRotationOps(storage: StorageAdapter, root: string): Promise<StoredRotationOp[]> {
  const raw = await storage.get(rotationOpsKey(root));
  if (!raw) return [];
  let rec: unknown;
  try { rec = JSON.parse(raw); } catch { return []; }
  return rotationOpsFromJson((rec as { v?: unknown; ops?: unknown })?.v === 1 ? (rec as { ops?: unknown }).ops : null);
}

/** R5-2: the stored-op list as plain JSON (the backup's rotops section uses the same encoding as storage). */
export const rotationOpsToJson = (ops: StoredRotationOp[]): unknown[] =>
  ops.map((o) => ({ mode: o.mode, leaf: o.leaf, epoch: o.epoch, hash: o.hash, at: o.at, op: encodeOp(o.op) }));

/** R5-2: parse a stored-op list (storage or backup); malformed entries are dropped. */
export function rotationOpsFromJson(list: unknown): StoredRotationOp[] {
  if (!Array.isArray(list)) return [];
  const out: StoredRotationOp[] = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const { mode, leaf, epoch, hash, at } = e as Record<string, unknown>;
    if (typeof mode !== "string" || !MODES.includes(mode)) continue;
    if (!Number.isInteger(leaf) || (leaf as number) < 0 || (leaf as number) >= TOTAL_LEAVES) continue;
    if (!Number.isInteger(epoch) || (epoch as number) < 0 || typeof at !== "number") continue;
    if (typeof hash !== "string" || !/^0x[0-9a-f]{64}$/.test(hash)) continue;
    const op = decodeOp((e as { op?: unknown }).op);
    if (!op) continue;
    out.push({ mode: mode as RotationOpMode, leaf: leaf as number, epoch: epoch as number, hash: hash as Hex, op, at });
  }
  return out;
}

export async function saveRotationOps(storage: StorageAdapter, root: string, ops: StoredRotationOp[]): Promise<void> {
  if (!ops.length) { await storage.remove(rotationOpsKey(root)); return; }
  await storage.set(rotationOpsKey(root), JSON.stringify({ v: 1, ops: rotationOpsToJson(ops) }));
}

/** R5-2: read-modify-write of one key's stored ops under an exclusive lock, so a restore merge and a send never drop each other's entries. */
export function updateRotationOps(storage: StorageAdapter, root: string, fn: (ops: StoredRotationOp[]) => StoredRotationOp[]): Promise<StoredRotationOp[]> {
  return withLock("rotop:" + root, async () => {
    const before = await loadRotationOps(storage, root);
    const after = fn(before);
    await saveRotationOps(storage, root, after);
    return after;
  });
}

/** Adds (or replaces, for the same leaf) one op: write-ahead (unsigned) before signing, signed after. */
export async function putRotationOp(storage: StorageAdapter, root: string, entry: StoredRotationOp): Promise<void> {
  await updateRotationOps(storage, root, (ops) => [...ops.filter((o) => o.leaf !== entry.leaf), entry]);
}

/** An op stored before its signature existed (R5-1 write-ahead record): "0x" until the signature is filled in. */
export const isUnsigned = (o: StoredRotationOp): boolean => o.op.signature === "0x";

/**
 * R5-2: union of two stored-op lists of one key, one entry per leaf. Only entries whose hash is the leaf's binding in
 * the (already merged) leaf journal are kept: any other entry could never be resent, so dropping it loses nothing.
 * For the same leaf and hash a signed entry wins over a write-ahead (unsigned) one; otherwise the existing one is kept.
 */
export function mergeRotationOps(mine: StoredRotationOp[], theirs: StoredRotationOp[], signed: Record<number, string>): StoredRotationOp[] {
  const byLeaf = new Map<number, StoredRotationOp>();
  for (const o of [...mine, ...theirs]) {
    // R5 review: callers bind every stored op's leaf before merging (importBackup), so an entry is dropped only if its
    // leaf is bound to another message; a CONFLICT leaf keeps its ops as evidence (it can never be signed again).
    const b = signed[o.leaf];
    if (b !== o.hash.slice(2) && b !== "conflict") continue;
    const cur = byLeaf.get(o.leaf);
    if (!cur || (isUnsigned(cur) && !isUnsigned(o))) byLeaf.set(o.leaf, o);
  }
  return [...byLeaf.values()].sort((x, y) => x.leaf - y.leaf);
}
