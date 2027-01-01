import { getAddress, isAddress, type Address, type Hex } from "viem";
import { concatBytes, fromUtf8, readU32, u32, utf8, zeroize } from "./bytes.ts";
import { TOTAL_LEAVES } from "./constants.ts";
import { fail } from "./errors.ts";
import { factoryByAddress } from "./factories.ts";
import { predictAccountAddress } from "./userop.ts";

export type KeyStatus = "active" | "pending" | "retired";

export interface KeyRecord {
  epoch: number;
  I: Hex;
  root: Hex;
  status: KeyStatus;
  createdAt: string;
  /** 32-byte LMS seed; null once retired (wiped). */
  seed: Uint8Array | null;
}

export interface AccountRecord {
  id: string;
  label: string;
  address: Address;
  factory: Address;
  salt: string;
  /** Initial daily limit (wei, decimal); part of the CREATE2 address. */
  dailyLimit: string;
  createdAt: string;
  keys: KeyRecord[];
}

export interface LeafSnapshot { next: number; signed: Record<string, string> }

export interface VaultData {
  v: 1;
  accounts: AccountRecord[];
  keysChangedAt: string | null;
  lastBackupAt: string | null;
  /** Only present inside backups. */
  leaves?: Record<string, LeafSnapshot>;
  /**
   * R5-2: backup format version. Absent means 1 (leaf journal only); 2 adds rotops. Only present inside backups.
   * A backup from a newer format is refused rather than restored with parts silently missing.
   */
  bv?: number;
  /** R5-2: stored signed rotation ops per key root (0x-prefixed), in the rotops.ts JSON encoding. Only inside backups. */
  rotops?: Record<string, unknown[]>;
  /** R5 integration: unsettled signed ordinary ops per key root (pendingops.ts JSON encoding). Only inside backups (format 2). */
  pendops?: Record<string, unknown[]>;
  /** R5 integration: held pending-send charges per account address (ledger items). Only inside backups (format 2). */
  pending?: Record<string, unknown[]>;
  /**
   * R5 review: install ids of other devices that held this vault's keys (the device a backup came from, and its own
   * peers). Their first choice of a free propose or cancel-only leaf is avoided, so a restored device never picks the
   * leaf the old device most likely signed for a rotation op that has not landed yet.
   */
  peers?: string[];
  /** R5-1: random id of this install (vault only, never copied into a backup, so every restore gets a fresh one). */
  installId?: string;
  /**
   * C-03: retired keys whose seed is still held until the rotation is confirmed, by account address (lower-case).
   * Vault only, never part of a backup.
   */
  retirements?: Record<string, { epoch: number; root: Hex; block: string | null; at: number }[]>;
  /** Guided v2.2 → v2.4 moves, by source account id. Vault only. */
  migrations?: Record<string, { fromId: string; toId: string; status: "created" | "partial" | "failed" | "done"; completed: string[]; lastError: string | null; startedAt: string }>;
}
// (C-03) `at` is the chain time in seconds when the retirement was first seen; `block` the head then, if known.

/** R5-2: the backup format this build writes; it reads every version up to it. */
export const BACKUP_FORMAT = 2;

const MAGIC = utf8("QPW1");
const hexRe = (bytes: number) => new RegExp("^0x[0-9a-f]{" + bytes * 2 + "}$");
const I_RE = hexRe(16), ROOT_RE = hexRe(32);
const isIso = (s: unknown): s is string => typeof s === "string" && !Number.isNaN(Date.parse(s));

export function validLabel(label: unknown): string {
  if (typeof label !== "string") return fail("INVALID_INPUT", "label must be a string");
  const l = label.normalize("NFC").trim();
  if (!l.length || [...l].length > 64 || /[\u0000-\u001f\u007f]/.test(l)) fail("INVALID_INPUT", "label must be 1-64 printable characters");
  return l;
}

/** Binary layout: "QPW1" | u32 jsonLength | json (no secrets) | 32-byte seeds. Seeds never become JS strings. */
export function encodeVault(d: VaultData): Uint8Array {
  const secrets: Uint8Array[] = [];
  const json = {
    // v2 (R5): pre-R5 builds refuse this payload instead of unlocking and rebuilding one-time-key state they cannot read.
    v: 2, keysChangedAt: d.keysChangedAt, peers: d.peers, lastBackupAt: d.lastBackupAt, leaves: d.leaves, bv: d.bv, rotops: d.rotops, pendops: d.pendops, pending: d.pending, installId: d.installId,
    ...(d.retirements && Object.keys(d.retirements).length ? { retirements: d.retirements } : {}),
    ...(d.migrations && Object.keys(d.migrations).length ? { migrations: d.migrations } : {}),
    accounts: d.accounts.map((a) => ({
      id: a.id, label: a.label, address: a.address, factory: a.factory, salt: a.salt, dailyLimit: a.dailyLimit, createdAt: a.createdAt,
      keys: a.keys.map((k) => {
        let secret = -1;
        if (k.seed) { if (k.seed.length !== 32) fail("CORRUPTED", "seed must be 32 bytes"); secret = secrets.length; secrets.push(k.seed); }
        return { epoch: k.epoch, I: k.I, root: k.root, status: k.status, createdAt: k.createdAt, secret };
      }),
    })),
  };
  const jb = utf8(JSON.stringify(json));
  return concatBytes(MAGIC, u32(jb.length), jb, ...secrets);
}

export function decodeVault(b: Uint8Array, opts: { allowLeaves: boolean }): VaultData {
  if (b.length < 8 || MAGIC.some((m, i) => b[i] !== m)) fail("CORRUPTED", "unknown vault payload");
  const jl = readU32(b, 4);
  if (8 + jl > b.length) fail("CORRUPTED", "truncated vault payload");
  let j: any;
  try { j = JSON.parse(fromUtf8(b.subarray(8, 8 + jl))); } catch { return fail("CORRUPTED", "unreadable vault payload"); }
  const sec = b.subarray(8 + jl);
  if (sec.length % 32 !== 0) fail("CORRUPTED", "bad secret section");
  const nSecrets = sec.length / 32;
  const used = new Set<number>();
  if (!j || (j.v !== 1 && j.v !== 2) || !Array.isArray(j.accounts)) fail("CORRUPTED", "bad vault structure");
  if (j.keysChangedAt !== null && !isIso(j.keysChangedAt)) fail("CORRUPTED", "bad keysChangedAt");
  if (j.lastBackupAt !== null && !isIso(j.lastBackupAt)) fail("CORRUPTED", "bad lastBackupAt");
  const ids = new Set<string>(), addrs = new Set<string>(), roots = new Set<string>();
  const accounts: AccountRecord[] = j.accounts.map((a: any): AccountRecord => {
    if (!a || typeof a.id !== "string" || !/^[0-9a-f]{32}$/.test(a.id) || ids.has(a.id)) fail("CORRUPTED", "bad account id");
    ids.add(a.id);
    if (typeof a.address !== "string" || !isAddress(a.address, { strict: false }) || typeof a.factory !== "string" || !isAddress(a.factory, { strict: false })) fail("CORRUPTED", "bad account address");
    if (!factoryByAddress(a.factory)) fail("CORRUPTED", "account uses an unknown factory");
    if (typeof a.salt !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(a.salt)) fail("CORRUPTED", "bad account salt");
    if (typeof a.dailyLimit !== "string" || !/^(0|[1-9][0-9]{0,38})$/.test(a.dailyLimit) || BigInt(a.dailyLimit) >= 1n << 128n) fail("CORRUPTED", "bad daily limit");
    if (!isIso(a.createdAt) || !Array.isArray(a.keys) || !a.keys.length) fail("CORRUPTED", "bad account record");
    const keys: KeyRecord[] = a.keys.map((k: any): KeyRecord => {
      if (!k || !Number.isInteger(k.epoch) || k.epoch < 0 || typeof k.I !== "string" || !I_RE.test(k.I) || typeof k.root !== "string" || !ROOT_RE.test(k.root)) fail("CORRUPTED", "bad key record");
      if (!["active", "pending", "retired"].includes(k.status) || !isIso(k.createdAt) || !Number.isInteger(k.secret)) fail("CORRUPTED", "bad key record");
      if (roots.has(k.root)) fail("CORRUPTED", "duplicate key");
      roots.add(k.root);
      let seed: Uint8Array | null = null;
      if (k.secret >= 0) {
        if (k.secret >= nSecrets || used.has(k.secret)) fail("CORRUPTED", "bad secret reference");
        used.add(k.secret);
        seed = sec.slice(32 * k.secret, 32 * k.secret + 32);
      } else if (k.status !== "retired") fail("CORRUPTED", "an active or pending key has no seed");
      return { epoch: k.epoch, I: k.I, root: k.root, status: k.status, createdAt: k.createdAt, seed };
    });
    const act = keys.filter((k) => k.status === "active"), pend = keys.filter((k) => k.status === "pending");
    if (act.length !== 1 || pend.length > 1) fail("CORRUPTED", "an account needs exactly one active key");
    if (pend.length && pend[0].epoch !== act[0].epoch + 1) fail("CORRUPTED", "pending key epoch must follow the active key");
    const first = keys.find((k) => k.epoch === 0);
    if (!first) fail("CORRUPTED", "account is missing its initial key");
    const address = getAddress(a.address);
    if (predictAccountAddress(first!.I, first!.root, BigInt(a.dailyLimit), BigInt(a.salt), getAddress(a.factory)) !== address) fail("CORRUPTED", "account address does not match its initial key");
    if (addrs.has(address)) fail("CORRUPTED", "duplicate account");
    addrs.add(address);
    return { id: a.id, label: validLabel(a.label), address, factory: getAddress(a.factory), salt: a.salt, dailyLimit: a.dailyLimit, createdAt: a.createdAt, keys };
  });
  if (used.size !== nSecrets) fail("CORRUPTED", "unreferenced secrets");
  let leaves: Record<string, LeafSnapshot> | undefined;
  if (j.leaves !== undefined) {
    if (!opts.allowLeaves || typeof j.leaves !== "object" || j.leaves === null) fail("CORRUPTED", "unexpected leaf section");
    leaves = {};
    for (const [root, s] of Object.entries<any>(j.leaves)) {
      if (!ROOT_RE.test(root) || !s || !Number.isInteger(s.next) || s.next < 0 || s.next > TOTAL_LEAVES || typeof s.signed !== "object" || s.signed === null) fail("CORRUPTED", "bad leaf snapshot");
      leaves[root] = { next: s.next, signed: { ...s.signed } };
    }
  }
  if (j.bv !== undefined && (!opts.allowLeaves || !Number.isInteger(j.bv) || j.bv < 1)) fail("CORRUPTED", "bad backup format version");
  if (j.bv !== undefined && j.bv > BACKUP_FORMAT) fail("CORRUPTED", "backup was made by a newer wallet version (format " + j.bv + "); update the wallet to restore it");
  let rotops: Record<string, unknown[]> | undefined;
  if (j.rotops !== undefined) {
    if (!opts.allowLeaves || (j.bv ?? 1) < 2 || typeof j.rotops !== "object" || j.rotops === null) fail("CORRUPTED", "unexpected rotation op section");
    rotops = {};
    for (const [root, list] of Object.entries<any>(j.rotops)) {
      if (!ROOT_RE.test(root) || !Array.isArray(list) || list.length > TOTAL_LEAVES) fail("CORRUPTED", "bad rotation op section");
      rotops[root] = list;
    }
  }
  const section = (name: string, x: unknown, keyOk: (k: string) => boolean): Record<string, unknown[]> | undefined => {
    if (x === undefined) return undefined;
    if (!opts.allowLeaves || (j.bv ?? 1) < 2 || typeof x !== "object" || x === null) fail("CORRUPTED", "unexpected " + name + " section");
    const out: Record<string, unknown[]> = {};
    for (const [k, list] of Object.entries<any>(x as Record<string, unknown>)) {
      if (!keyOk(k) || !Array.isArray(list) || list.length > TOTAL_LEAVES) fail("CORRUPTED", "bad " + name + " section");
      out[k] = list;
    }
    return out;
  };
  const pendops = section("pending op", j.pendops, (k) => ROOT_RE.test(k));
  const pending = section("pending send", j.pending, (k) => isAddress(k, { strict: false }));
  if (j.peers !== undefined && (!Array.isArray(j.peers) || j.peers.length > 64 || !j.peers.every((p: unknown) => typeof p === "string" && /^[0-9a-f]{32}$/.test(p)))) fail("CORRUPTED", "bad peer list");
  if (j.installId !== undefined && (opts.allowLeaves || typeof j.installId !== "string" || !/^[0-9a-f]{32}$/.test(j.installId))) fail("CORRUPTED", "bad install id");
  let retirements: VaultData["retirements"];
  if (j.retirements !== undefined) {
    // C-03: absent in vaults written before this field existed; those open unchanged.
    if (opts.allowLeaves || typeof j.retirements !== "object" || j.retirements === null || Array.isArray(j.retirements)) fail("CORRUPTED", "bad retirement record");
    retirements = {};
    for (const [addr, list] of Object.entries<any>(j.retirements)) {
      if (!isAddress(addr, { strict: false }) || !Array.isArray(list) || list.length > 64) fail("CORRUPTED", "bad retirement record");
      retirements[addr.toLowerCase()] = list.map((r: any) => {
        if (!r || !Number.isInteger(r.epoch) || r.epoch < 0 || typeof r.root !== "string" || !ROOT_RE.test(r.root) || !(r.block === null || (typeof r.block === "string" && /^[0-9]{1,30}$/.test(r.block))) || !Number.isFinite(r.at)) fail("CORRUPTED", "bad retirement record");
        return { epoch: r.epoch, root: r.root, block: r.block, at: r.at };
      });
    }
  }
  let migrations: VaultData["migrations"];
  if (j.migrations !== undefined) {
    if (opts.allowLeaves || typeof j.migrations !== "object" || j.migrations === null || Array.isArray(j.migrations)) fail("CORRUPTED", "bad migration record");
    migrations = {};
    for (const [fromId, m] of Object.entries<any>(j.migrations)) {
      if (!/^[0-9a-f]{32}$/.test(fromId) || !m || m.fromId !== fromId || typeof m.toId !== "string" || !/^[0-9a-f]{32}$/.test(m.toId)) fail("CORRUPTED", "bad migration record");
      if (!["created", "partial", "failed", "done"].includes(m.status) || !Array.isArray(m.completed) || m.completed.length > 16) fail("CORRUPTED", "bad migration record");
      if (!(m.lastError === null || typeof m.lastError === "string") || typeof m.startedAt !== "string") fail("CORRUPTED", "bad migration record");
      migrations[fromId] = { fromId, toId: m.toId, status: m.status, completed: m.completed.map(String), lastError: m.lastError, startedAt: m.startedAt };
    }
  }
  return { v: 1, accounts, keysChangedAt: j.keysChangedAt, lastBackupAt: j.lastBackupAt, leaves, ...(j.bv !== undefined ? { bv: j.bv } : {}), ...(rotops ? { rotops } : {}), ...(pendops ? { pendops } : {}), ...(pending ? { pending } : {}), ...(j.installId ? { installId: j.installId } : {}), ...(j.peers?.length ? { peers: [...j.peers] } : {}), ...(retirements && Object.keys(retirements).length ? { retirements } : {}), ...(migrations && Object.keys(migrations).length ? { migrations } : {}) };
}

export function wipeVault(d: VaultData | null | undefined): void {
  if (!d) return;
  for (const a of d.accounts) for (const k of a.keys) { zeroize(k.seed); k.seed = null; }
  d.accounts.length = 0;
}

export function cloneKey(k: KeyRecord): KeyRecord { return { ...k, seed: k.seed ? Uint8Array.from(k.seed) : null }; }
