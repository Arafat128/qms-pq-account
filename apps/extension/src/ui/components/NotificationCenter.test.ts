import { describe, expect, it } from "vitest";
import { collectNotifications } from "./NotificationCenter";
import type { AccountView, SecurityAlertView, StateView } from "../../shared/messages";

const baseState = (over: Partial<StateView> = {}): StateView => ({
  hasVault: true,
  locked: false,
  backupDone: true,
  backupStale: false,
  backupAt: Date.now(),
  activeAccountId: "a1",
  autoLockMinutes: 5,
  unlockRetryAt: 0,
  kdfProgress: null,
  restoredDevice: false,
  recovery: null,
  hasRecoveryPhrase: true,
  ...over,
});

const baseView = (over: Partial<AccountView> = {}): AccountView => ({
  id: "a1",
  label: "Main",
  address: "0x1111111111111111111111111111111111111111",
  balanceWei: "1000000000000000000",
  leaf: { used: 10, total: 1024, warn: false, urgent: false, remaining: 1014, mustRotate: false },
  status: {
    deployed: true,
    dailyLimitWei: "10000000000000000000",
    remainingTodayWei: "10000000000000000000",
    keyHeld: true,
    pendingDailyLimit: null,
    rotation: { phase: "not-proposed", executeAfter: null, chainTime: 1000 },
  },
  ...over,
});

describe("NotificationCenter collectNotifications", () => {
  it("collects non-critical notices (recovery, restoredDevice, pending rotation, watch-degraded) and deduplicates", () => {
    const state = baseState({
      backupDone: false,
      restoredDevice: true,
      recovery: { skippedLeaves: 143, blockedProposeLeaves: [1008, 1009], blockedCancelLeaves: [] },
    });
    const view = baseView({
      status: {
        ...baseView().status!,
        rotation: { phase: "proposed", executeAfter: 5000, chainTime: 1000 },
      },
    });
    const alerts: SecurityAlertView[] = [
      { accountId: "a1", label: "Main", kind: "watch-degraded", since: 1000, executeAfter: null, chainTime: null, extraUses: 3 },
      { accountId: "a1", label: "Main", kind: "watch-degraded", since: 2000, executeAfter: null, chainTime: null, extraUses: 4 },
      { accountId: "a1", label: "Main", kind: "foreign-rotation", since: 1000, executeAfter: 5000, chainTime: 1000, extraUses: 0 },
    ];

    const list = collectNotifications(view, state, alerts);
    const ids = list.map((n) => n.id);
    expect(ids).toContain("backup-needed");
    expect(ids).toContain("recovery-notice:143");
    expect(ids).toContain("restored-one-device");
    expect(ids).toContain("rotation-pending:5000");
    expect(ids.filter((id) => id === "watch-degraded:a1")).toHaveLength(1);
    expect(ids.some((id) => id.includes("foreign-rotation"))).toBe(false);
  });

  it("returns empty list when wallet is clean and backed up", () => {
    expect(collectNotifications(baseView(), baseState(), [])).toEqual([]);
  });
});
