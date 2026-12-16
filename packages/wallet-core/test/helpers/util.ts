import { MemoryStorage, type StorageAdapter } from "../../src/storage.ts";
import { WalletCore } from "../../src/wallet.ts";
import { FakeNet } from "./fakenet.ts";

export const PASS = "orbit-Lantern-47-quiet-Harbor";
export const PASS2 = "violet Tundra 93 brisk Canyon!";

export class CrashError extends Error {}

/** Storage whose n-th set (counting from 1) throws before writing, like a browser killed mid-operation. */
export class CrashingStorage implements StorageAdapter {
  sets = 0;
  crashAt = Infinity;
  readonly inner: MemoryStorage;
  constructor(inner: MemoryStorage = new MemoryStorage()) { this.inner = inner; }
  async get(k: string) { return this.inner.get(k); }
  async set(k: string, v: string) { this.sets++; if (this.sets === this.crashAt) throw new CrashError("simulated crash"); return this.inner.set(k, v); }
  async remove(k: string) { return this.inner.remove(k); }
}

export function newWallet(storage: StorageAdapter, net: FakeNet, extra: Partial<ConstructorParameters<typeof WalletCore>[0]> = {}) {
  return new WalletCore({ storage, chain: net, bundler: net, receiptPollMs: 1, receiptTimeoutMs: 50, restoreSkipSpan: 0, resyncJitterSpan: 0, ...extra });
}

export const RECIPIENT = "0x00000000000000000000000000000000000000aa";
