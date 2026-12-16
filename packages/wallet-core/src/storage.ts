/** Persistent key-value storage. Each set must be atomic for its key (chrome.storage.local is). */
export interface StorageAdapter {
  get(key: string): Promise<string | null | undefined>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export class MemoryStorage implements StorageAdapter {
  readonly data = new Map<string, string>();
  async get(key: string) { return this.data.get(key) ?? null; }
  async set(key: string, value: string) { this.data.set(key, value); }
  async remove(key: string) { this.data.delete(key); }
}

/** Minimal shape of chrome.storage.local (MV3, promise form), so this package needs no chrome typings. */
export interface ChromeStorageArea {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string): Promise<void>;
}

export function chromeStorageAdapter(area: ChromeStorageArea): StorageAdapter {
  return {
    async get(key) { const v = (await area.get(key))[key]; return typeof v === "string" ? v : null; },
    async set(key, value) { await area.set({ [key]: value }); },
    async remove(key) { await area.remove(key); },
  };
}

export const STORAGE_KEYS = {
  vault: "qms-pq/vault",
  leafA: (root: string) => "qms-pq/leaf/" + root + "/a",
  leafB: (root: string) => "qms-pq/leaf/" + root + "/b",
  app: (name: string) => "qms-pq/app/" + name,
  rotationOps: (root: string) => "qms-pq/rotop/" + root,
  pendingOps: (root: string) => "qms-pq/pendop/" + root,
} as const;
