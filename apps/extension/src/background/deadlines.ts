/** Deadlines that keep restore and the exclusive wallet queue from waiting forever. */

export const deadlines = {
  /** How long importBackup may wait to enter exclusive() before failing with a busy error. */
  importQueueWaitMs: 8_000,
  /** Backstop for any exclusive() operation, including send/rotation receipt waits (core receipt timeout is 180 s). */
  exclusiveOpMs: 240_000,
  /** Overall deadline for one restore/merge, including KDF and chain checks. Nothing is written until those checks pass. */
  restoreMs: 90_000,
  /** Cheap extension API ping while a request is in flight, so Chrome does not freeze the service worker. */
  keepAliveMs: 20_000,
};

const DEFAULTS = { ...deadlines };

export function setDeadlinesForTest(p: Partial<typeof deadlines>): void {
  Object.assign(deadlines, p);
}

export function resetDeadlinesForTest(): void {
  Object.assign(deadlines, DEFAULTS);
}

export class DeadlineError extends Error {
  constructor(public readonly what: string, public readonly ms: number) {
    super(what + " timed out after " + ms + " ms");
    this.name = "DeadlineError";
  }
}

export async function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new DeadlineError(what, ms)), Math.max(1, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
