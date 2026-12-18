import { describe, expect, it } from "vitest";
import {
  beginWcPairing,
  cancelWcPairing,
  failWcPairing,
  INITIAL_WC_FLOW,
  markWcWaiting,
  postConnectRoute,
  reconcileWcSessions,
} from "./wcNav";
import type { WcSessionView } from "../../shared/messages";

const session = (topic: string, name: string): WcSessionView => ({
  topic,
  name,
  origin: "https://qwap.example",
  icon: null,
  expiresAt: Date.now() + 86_400_000,
});

describe("WalletConnect connection navigation state machine", () => {
  it("auto-navigates to home when a new WalletConnect session connects after pairing", () => {
    const existing = [session("old-topic", "Old DEX")];
    let st = beginWcPairing(existing);
    expect(st.phase).toBe("pairing");

    st = markWcWaiting(st);
    expect(st.phase).toBe("waiting");

    // Existing session alone does not trigger navigation
    const same = reconcileWcSessions(st, existing);
    expect(same.newlyConnected).toBeNull();
    expect(same.state.phase).toBe("waiting");

    // Newly approved session triggers transition + navigation target
    const next = reconcileWcSessions(st, [...existing, session("new-topic", "Qwap DEX")]);
    expect(next.newlyConnected?.topic).toBe("new-topic");
    expect(next.newlyConnected?.name).toBe("Qwap DEX");
    expect(next.state.phase).toBe("connected");
    expect(postConnectRoute("walletconnect")).toEqual({ name: "home" });
  });

  it("does not navigate away when idle or on Settings ConnectedSites mode", () => {
    const res = reconcileWcSessions(INITIAL_WC_FLOW, [session("any", "App")]);
    expect(res.newlyConnected).toBeNull();
    expect(postConnectRoute("all")).toBeNull();
  });

  it("cleanly resets on cancellation or rejection", () => {
    const st = markWcWaiting(beginWcPairing([]));
    expect(st.phase).toBe("waiting");
    const cancelled = cancelWcPairing();
    expect(cancelled).toEqual(INITIAL_WC_FLOW);
  });

  it("captures pairing errors without stranding the flow", () => {
    const failed = failWcPairing("Relay timed out");
    expect(failed.phase).toBe("error");
    expect(failed.error).toBe("Relay timed out");
    // User can immediately retry
    const retry = beginWcPairing([]);
    expect(retry.phase).toBe("pairing");
    expect(retry.error).toBeNull();
  });
});
