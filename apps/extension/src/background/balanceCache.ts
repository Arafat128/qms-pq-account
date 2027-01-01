import type { BatchedBalances } from "../core/chain";

export interface BalanceSnapshot {
  balanceWei: string | null;
  tokens: Record<string, string | null>;
  updatedAt: number;
}

export interface SessionBalanceStore {
  read(): Promise<Record<string, BalanceSnapshot>>;
  write(map: Record<string, BalanceSnapshot>): Promise<void>;
  clear(): Promise<void>;
}

export const SESSION_BALANCE_KEY = "pqBalanceCacheV1";
let sessionWrites: Promise<unknown> = Promise.resolve();

export function chromeSessionBalanceStore(): SessionBalanceStore {
  return {
    async read() {
      try {
        const got = await chrome.storage?.session?.get(SESSION_BALANCE_KEY);
        const raw = got?.[SESSION_BALANCE_KEY];
        return raw && typeof raw === "object" ? (raw as Record<string, BalanceSnapshot>) : {};
      } catch {
        return {};
      }
    },
    async write(map) {
      try {
        // Serialised with clear(): a write queued before a lock must not land after the wipe.
        sessionWrites = sessionWrites.then(() => chrome.storage?.session?.set({ [SESSION_BALANCE_KEY]: map }), () => undefined);
        await sessionWrites;
      } catch { /* ignore */ }
    },
    async clear() {
      try {
        sessionWrites = sessionWrites.then(() => chrome.storage?.session?.remove(SESSION_BALANCE_KEY), () => undefined);
        await sessionWrites;
      } catch { /* ignore */ }
    },
  };
}

/**
 * In-memory (and session-only, never local-storage plaintext) balance cache with in-flight deduplication.
 * Preserves QMS-05: cleared on lock and never written to persistent plaintext storage.
 */
export class BalanceCache {
  private readonly cache = new Map<string, BalanceSnapshot>();
  private readonly inFlight = new Map<string, Promise<BalanceSnapshot>>();
  private hydrated = false;
  /** Bumped by clear() (lock). A refresh or hydrate that started before the bump must not write afterwards. */
  private generation = 0;
  /** Per-account version, bumped by invalidate() (after a send). An older refresh must not overwrite a newer one. */
  private readonly versions = new Map<string, number>();
  /** Monotonic start order of refreshes, to tell which result is newer. */
  private seq = 0;
  private readonly latestApplied = new Map<string, number>();

  constructor(
    private readonly store?: SessionBalanceStore,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async hydrate(): Promise<void> {
    if (this.hydrated || !this.store) return;
    this.hydrated = true;
    const gen = this.generation;
    const saved = await this.store.read();
    if (gen !== this.generation) return;
    for (const [k, v] of Object.entries(saved)) {
      if (v && typeof v === "object" && typeof v.updatedAt === "number" && !this.cache.has(k)) {
        this.cache.set(k, v);
      }
    }
  }

  getCached(accountId: string): BalanceSnapshot | null {
    return this.cache.get(accountId) ?? null;
  }

  isFresh(accountId: string, maxAgeMs: number): boolean {
    const snap = this.cache.get(accountId);
    return !!snap && this.now() - snap.updatedAt <= maxAgeMs;
  }

  /**
   * Deduplicates concurrent refreshes for the same accountId.
   * Non-null fresh values overwrite cached ones; null values preserve previous cached values only if
   * preserveOnNull is true, while the returned snapshot reflects the fresh fetch result.
   */
  async refresh(
    accountId: string,
    fetcher: () => Promise<BatchedBalances>,
  ): Promise<BalanceSnapshot> {
    await this.hydrate();
    const existing = this.inFlight.get(accountId);
    if (existing) return existing;

    const gen = this.generation;
    const ver = this.versions.get(accountId) ?? 0;
    const started = ++this.seq;
    const task: Promise<BalanceSnapshot> = (async () => {
      const prev = this.cache.get(accountId);
      const fresh = await fetcher();
      const mergedTokens: Record<string, string | null> = { ...(prev?.tokens ?? {}) };
      for (const [addr, val] of Object.entries(fresh.tokens)) {
        if (val !== null || !(addr in mergedTokens)) mergedTokens[addr] = val;
      }
      const cachedSnap: BalanceSnapshot = {
        balanceWei: fresh.balanceWei ?? prev?.balanceWei ?? null,
        tokens: mergedTokens,
        updatedAt: this.now(),
      };
      const current = gen === this.generation && ver === (this.versions.get(accountId) ?? 0);
      const newer = started > (this.latestApplied.get(accountId) ?? 0);
      if (current && newer && (cachedSnap.balanceWei !== null || Object.values(cachedSnap.tokens).some((v) => v !== null))) {
        this.latestApplied.set(accountId, started);
        this.cache.set(accountId, cachedSnap);
        void this.persist(gen);
      }
      return {
        balanceWei: fresh.balanceWei,
        tokens: fresh.tokens,
        updatedAt: cachedSnap.updatedAt,
      };
    })().finally(() => {
      if (this.inFlight.get(accountId) === task) this.inFlight.delete(accountId);
    });

    this.inFlight.set(accountId, task);
    return task;
  }

  invalidate(accountId?: string): void {
    if (accountId) {
      this.versions.set(accountId, (this.versions.get(accountId) ?? 0) + 1);
      this.inFlight.delete(accountId);
      const prev = this.cache.get(accountId);
      if (prev) this.cache.set(accountId, { ...prev, updatedAt: 0 });
    } else {
      for (const k of this.cache.keys()) this.versions.set(k, (this.versions.get(k) ?? 0) + 1);
      this.inFlight.clear();
      for (const [k, v] of this.cache.entries()) this.cache.set(k, { ...v, updatedAt: 0 });
    }
  }

  clear(): void {
    this.generation++;
    this.cache.clear();
    this.versions.clear();
    this.latestApplied.clear();
    this.inFlight.clear();
    this.hydrated = false;
    void this.store?.clear();
  }

  private async persist(gen = this.generation): Promise<void> {
    if (!this.store || gen !== this.generation) return;
    const obj: Record<string, BalanceSnapshot> = {};
    for (const [k, v] of this.cache.entries()) obj[k] = v;
    await this.store.write(obj);
  }
}
