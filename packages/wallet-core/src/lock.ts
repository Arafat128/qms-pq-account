import { CoreError } from "./errors.ts";

const tails = new Map<string, Promise<unknown>>();

/** Default wait to acquire a named lock. Holding the lock is bounded by the caller's own deadlines. */
export const LOCK_WAIT_MS = 60_000;

function inProcess<T>(name: string, fn: () => Promise<T>, waitMs: number): Promise<T> {
  const prev = tails.get(name) ?? Promise.resolve();
  let started = false;
  let cancelled = false;
  const run = prev.then(async () => {
    if (cancelled) throw new CoreError("CHAIN", "timed out waiting for the wallet lock " + name);
    started = true;
    return fn();
  }, async () => {
    if (cancelled) throw new CoreError("CHAIN", "timed out waiting for the wallet lock " + name);
    started = true;
    return fn();
  });
  const tail = run.then(() => undefined, () => undefined);
  tails.set(name, tail);
  void tail.then(() => { if (tails.get(name) === tail) tails.delete(name); });
  if (!(waitMs > 0) || !Number.isFinite(waitMs)) return run;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!started) {
        cancelled = true;
        reject(new CoreError("CHAIN", "timed out waiting for the wallet lock " + name));
      }
    }, waitMs);
    run.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

interface LockManagerLike {
  request<T>(name: string, opts: { mode: "exclusive"; signal?: AbortSignal }, cb: () => Promise<T>): Promise<T>;
}

/**
 * Exclusive section keyed by name: serialized inside this JS realm, and across extension contexts of the same
 * origin through the Web Locks API when it exists (MV3 service worker, popup and pages all share it).
 * Waiting to acquire the lock is bounded; a holder that never releases cannot stall restore forever.
 */
export function withLock<T>(name: string, fn: () => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
  if (!locks) return inProcess(name, fn, waitMs);
  return inProcess(name, () => requestWebLock(locks, name, fn, waitMs), waitMs);
}

async function requestWebLock<T>(locks: LockManagerLike, name: string, fn: () => Promise<T>, waitMs: number): Promise<T> {
  if (!(waitMs > 0) || !Number.isFinite(waitMs) || typeof AbortController === "undefined") {
    return locks.request("qms-pq:" + name, { mode: "exclusive" }, fn);
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), waitMs);
  try {
    return await locks.request("qms-pq:" + name, { mode: "exclusive", signal: ac.signal }, fn);
  } catch (e) {
    if (ac.signal.aborted) throw new CoreError("CHAIN", "timed out waiting for the wallet lock " + name);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
