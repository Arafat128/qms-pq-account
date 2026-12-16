import type { StorageAdapter } from "../core/types";

/** chrome.storage-backed StorageAdapter. Values must be JSON-serialisable; keys are namespaced by prefix. */
export class ChromeStorageAdapter implements StorageAdapter {
  constructor(private readonly area: chrome.storage.StorageArea, private readonly prefix: string) {
    if (!/^[a-z]+:$/.test(prefix)) throw new Error("invalid storage prefix");
  }
  async get<T = unknown>(key: string): Promise<T | undefined> {
    const k = this.prefix + key;
    const out = await this.area.get(k);
    return out[k] as T | undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    await this.area.set({ [this.prefix + key]: value });
  }
  async remove(key: string): Promise<void> {
    await this.area.remove(this.prefix + key);
  }
}
