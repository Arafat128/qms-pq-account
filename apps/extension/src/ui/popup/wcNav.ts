import type { WcSessionView } from "../../shared/messages";

export type WcFlowPhase = "idle" | "pairing" | "waiting" | "connected" | "error";

export interface WcFlowState {
  phase: WcFlowPhase;
  baselineTopics: string[];
  connectedSession: WcSessionView | null;
  error: string | null;
}

export const INITIAL_WC_FLOW: WcFlowState = {
  phase: "idle",
  baselineTopics: [],
  connectedSession: null,
  error: null,
};

/** Starts a pairing attempt, snapshotting existing session topics so only a brand-new session triggers auto-navigation. */
export function beginWcPairing(existing: readonly WcSessionView[]): WcFlowState {
  return {
    phase: "pairing",
    baselineTopics: existing.map((s) => s.topic),
    connectedSession: null,
    error: null,
  };
}

/** Called once wcPair resolves and the wallet is waiting for the user to approve the session proposal. */
export function markWcWaiting(state: WcFlowState): WcFlowState {
  if (state.phase !== "pairing") return state;
  return { ...state, phase: "waiting", error: null };
}

/** Checks updated active sessions; returns the newly connected session when pairing/waiting succeeds. */
export function reconcileWcSessions(
  state: WcFlowState,
  sessions: readonly WcSessionView[],
): { state: WcFlowState; newlyConnected: WcSessionView | null } {
  if (state.phase !== "pairing" && state.phase !== "waiting") {
    return { state, newlyConnected: null };
  }
  const baseline = new Set(state.baselineTopics);
  const fresh = sessions.find((s) => !baseline.has(s.topic)) ?? null;
  if (!fresh) return { state, newlyConnected: null };
  return {
    state: {
      ...state,
      phase: "connected",
      connectedSession: fresh,
      error: null,
    },
    newlyConnected: fresh,
  };
}

/** Handles user cancellation or rejection while waiting for a WalletConnect proposal. */
export function cancelWcPairing(): WcFlowState {
  return INITIAL_WC_FLOW;
}

/** Handles a WalletConnect pairing error without stranding the user. */
export function failWcPairing(error: string): WcFlowState {
  return {
    phase: "error",
    baselineTopics: [],
    connectedSession: null,
    error,
  };
}

/** Target route after a successful WalletConnect connection from the given ConnectedSites mode. */
export function postConnectRoute(mode: "all" | "walletconnect"): { name: "home" } | null {
  return mode === "walletconnect" ? { name: "home" } : null;
}
