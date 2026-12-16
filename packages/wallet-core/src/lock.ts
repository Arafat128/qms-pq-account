const tails = new Map<string, Promise<unknown>>();

function inProcess<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(name) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  tails.set(name, tail);
  void tail.then(() => { if (tails.get(name) === tail) tails.delete(name); });
  return run;
}

interface LockManagerLike { request<T>(name: string, opts: { mode: "exclusive" }, cb: () => Promise<T>): Promise<T> }

/**
 * Exclusive section keyed by name: serialized inside this JS realm, and across extension contexts of the same
 * origin through the Web Locks API when it exists (MV3 service worker, popup and pages all share it).
 */
export function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
  return inProcess(name, locks ? () => locks.request("qms-pq:" + name, { mode: "exclusive" }, fn) : fn);
}
