import { useMemo } from "react";
import { urgencyOf, type AccountView, type SecurityAlertView, type StateView } from "../../shared/messages";
import { recoveryLines, rotationUrgency } from "../copy";
import { Icon, type IconName } from "./Icon";
import { Countdown } from "./ui";
import type { Nav } from "../popup/PopupApp";

export interface WalletNotification {
  id: string;
  tone: "info" | "warn" | "danger";
  icon: IconName;
  title: string;
  body: string;
  actionLabel?: string;
  route?: Parameters<Nav>[0];
  countdown?: { until: number; chainTime: number };
}

/**
 * Collects non-critical informational & security notices for the Notification Center,
 * deduplicated by stable ID so the same notice is never repeated.
 * Critical alerts (foreign-rotation, foreign-signer pause, key-changed, mustRotate) remain
 * prominent on Home and are never hidden here.
 */
export function collectNotifications(
  view: AccountView | null,
  state: StateView | null,
  securityAlerts: readonly SecurityAlertView[],
): WalletNotification[] {
  const out: WalletNotification[] = [];
  const seen = new Set<string>();
  const add = (n: WalletNotification) => {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    out.push(n);
  };

  const leaf = view?.leaf;
  const status = view?.status ?? null;
  const phase = status?.rotation.phase;

  if (state && !state.backupDone) {
    add({
      id: "backup-needed",
      tone: "warn",
      icon: "shield",
      title: "Back up your wallet",
      body: "Create your 12-word recovery phrase before sending funds so you can recover this account.",
      actionLabel: "Open backup",
      route: { name: "backup" },
    });
  } else if (state && state.backupDone && state.backupStale) {
    add({
      id: "backup-stale",
      tone: "warn",
      icon: "shield",
      title: "Backup out of date",
      body: "A key or account was added since your last backup. Export a fresh backup so older files don't miss it.",
      actionLabel: "Update backup",
      route: { name: "backup" },
    });
  }

  if (state?.recovery) {
    const lines = recoveryLines(state.recovery);
    add({
      id: "recovery-notice:" + state.recovery.skippedLeaves,
      tone: "warn",
      icon: "key",
      title: "Keys skipped for safety",
      body: lines.join(" "),
      actionLabel: "Key rotation",
      route: { name: "rotation" },
    });
  }

  if (state?.restoredDevice) {
    add({
      id: "restored-one-device",
      tone: "warn",
      icon: "alert",
      title: "Use one device at a time",
      body: "This wallet was restored from a backup. Never sign from two devices with the same backup: their one-time keys could collide. Stop using the other copy.",
    });
  }

  if (phase === "proposed" && status?.rotation.executeAfter) {
    add({
      id: "rotation-pending:" + status.rotation.executeAfter,
      tone: "info",
      icon: "key",
      title: "Key rotation pending",
      body: "Your new post-quantum signing key is scheduled to activate after the security delay.",
      actionLabel: "Open key rotation",
      route: { name: "rotation" },
      countdown: { until: status.rotation.executeAfter, chainTime: status.rotation.chainTime },
    });
  } else if (phase === "ready") {
    add({
      id: "rotation-ready:" + (view?.id ?? "acct"),
      tone: "info",
      icon: "key",
      title: "New key ready to activate",
      body: "The 48-hour security delay is over. Activate your new signing key in Key rotation.",
      actionLabel: "Activate key",
      route: { name: "rotation" },
    });
  } else if (phase === "half-pending") {
    add({
      id: "rotation-half:" + (view?.id ?? "acct"),
      tone: "warn",
      icon: "key",
      title: "Key rotation stuck",
      body: "Your proposal was recorded but its security delay never started. Cancel it and propose again.",
      actionLabel: "Open key rotation",
      route: { name: "rotation" },
    });
  }

  if (leaf && leaf.warn && phase === "not-proposed") {
    const u = urgencyOf(leaf);
    if (u === "soon") {
      const msg = rotationUrgency(u);
      if (msg) {
        add({
          id: "rotation-soon:" + (view?.id ?? "acct"),
          tone: "info",
          icon: "key",
          title: msg.title + ": signing keys running low",
          body: leaf.remaining + " ordinary one-time signatures left. Start a rotation soon.",
          actionLabel: "Rotate key",
          route: { name: "rotation" },
        });
      }
    }
  }

  for (const a of securityAlerts) {
    if (a.kind === "leaf-unverified") {
      const uses = a.extraUses > 0
        ? a.extraUses + " use(s) of this signing key on chain couldn't be matched to this wallet"
        : "the key-use check was incomplete";
      add({
        id: "leaf-unverified:" + a.accountId,
        tone: "warn",
        icon: "alert",
        title: "Couldn't verify recent key use",
        body: a.label + ": " + uses + ", because the network's transaction history couldn't be read completely. This isn't proof of a problem, and it isn't confirmed safe either. The wallet checks again every few minutes; add a backup RPC in Settings → Advanced Settings if this continues.",
      });
    }
    if (a.kind === "watch-degraded") {
      add({
        id: "watch-degraded:" + a.accountId,
        tone: "info",
        icon: "info",
        title: "Security watch paused",
        body: a.label + ": couldn't reach the network for " + a.extraUses + " checks. It will retry automatically.",
      });
    }
  }

  return out;
}

export function NotificationCenter({
  items,
  readIds,
  onMarkAllRead,
  onMarkRead,
  nav,
}: {
  items: WalletNotification[];
  readIds: ReadonlySet<string>;
  onMarkAllRead: () => void;
  onMarkRead: (id: string) => void;
  nav: Nav;
}) {
  const unreadCount = useMemo(() => items.filter((n) => !readIds.has(n.id)).length, [items, readIds]);

  return (
    <div className="screen stack" data-testid="notification-center">
      <div className="screen-head">
        <button type="button" className="icon-btn" onClick={() => nav({ name: "home" })} aria-label="Back">
          <Icon name="back" size={18} />
        </button>
        <h2>Notifications</h2>
        {unreadCount > 0 && (
          <button type="button" className="link" onClick={onMarkAllRead} data-testid="notif-mark-all">
            Mark all read
          </button>
        )}
      </div>

      {items.length === 0 ? (
        <div className="empty" data-testid="notif-empty">
          <Icon name="bell" size={26} />
          <p>All caught up. No notifications right now.</p>
        </div>
      ) : (
        <div className="stack-sm" data-testid="notif-list">
          {items.map((n) => {
            const unread = !readIds.has(n.id);
            return (
              <div
                key={n.id}
                className={"notif-card tone-" + n.tone + (unread ? " unread" : "")}
                data-testid={n.id.startsWith("recovery-notice:") ? "recovery-home" : "notif-item"}
              >
                <span className={"notif-icon tone-" + n.tone}><Icon name={n.icon} size={16} /></span>
                <div className="notif-body">
                  <div className="notif-head">
                    <strong>{n.title}</strong>
                    {unread && <span className="notif-dot" aria-label="Unread" />}
                  </div>
                  <p className="micro">
                    {n.body}
                    {n.countdown && (
                      <> Activates in <b><Countdown until={n.countdown.until} chainTime={n.countdown.chainTime} /></b>.</>
                    )}
                  </p>
                  {n.actionLabel && n.route && (
                    <button
                      type="button"
                      className="link strong"
                      onClick={() => { onMarkRead(n.id); nav(n.route!); }}
                    >
                      {n.actionLabel} →
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

    </div>
  );
}
