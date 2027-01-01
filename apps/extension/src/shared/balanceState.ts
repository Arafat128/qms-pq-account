export type BalanceDisplay =
  | { kind: "loading" }
  | { kind: "value"; wei: string; refreshing: boolean; staleError: string | null }
  | { kind: "error"; message: string };

export interface BalanceDisplayInput {
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  balanceWei: string | null;
  cachedBalanceWei?: string | null;
}

/**
 * Guarantees the UI never shows a blank balance:
 * - If a live or cached balance exists, always render it (marking refreshing or staleError alongside it).
 * - Otherwise, if still loading, show an explicit loading state.
 * - Otherwise, show an explicit error state with a Retry action.
 */
export function resolveBalanceDisplay(input: BalanceDisplayInput): BalanceDisplay {
  const wei = input.balanceWei ?? input.cachedBalanceWei ?? null;
  if (wei !== null) {
    return {
      kind: "value",
      wei,
      refreshing: input.refreshing,
      staleError: input.error,
    };
  }
  if (input.loading) return { kind: "loading" };
  return {
    kind: "error",
    message: input.error || "Couldn't load balance from the network.",
  };
}
