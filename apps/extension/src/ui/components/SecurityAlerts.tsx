import { useCallback, useEffect, useState } from "react";
import type { SecurityAlertView, SecurityAlertsView } from "../../shared/messages";
import { api, errorText } from "../api";
import { Button, Notice } from "./ui";

const left = (a: SecurityAlertView, now: number) => {
  if (a.executeAfter === null || a.chainTime === null) return null;
  const s = Math.max(0, a.executeAfter - a.chainTime - Math.floor((now - a.since) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return s === 0 ? "now" : h > 0 ? h + " h " + m + " min" : m + " min";
};

/**
 * R-01 critical security alerts: foreign key rotation, key use elsewhere, or unexpected key change.
 * Non-critical watch-degraded info is shown in NotificationCenter unless includeInfo is true.
 */
export function SecurityAlerts({ locked, includeInfo = false, compact = false, onOpenNotifications, onCancelled }: { locked: boolean; includeInfo?: boolean; compact?: boolean; onOpenNotifications?: () => void; onCancelled?: () => void }) {
  const [view, setView] = useState<SecurityAlertsView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const load = useCallback(() => api({ type: "getSecurityAlerts" }).then(setView, () => undefined), []);
  useEffect(() => { void load(); const t = setInterval(() => { void load(); setNow(Date.now()); }, 5000); return () => clearInterval(t); }, [load, locked]);

  const cancel = async (a: SecurityAlertView) => {
    setBusy(a.accountId); setError(null);
    try { await api({ type: "cancelRotationFor", accountId: a.accountId }); setConfirm(null); onCancelled?.(); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(null); void load(); }
  };
  const dismiss = async (a: SecurityAlertView) => {
    try { setView(await api({ type: "dismissSecurityAlert", accountId: a.accountId, kind: a.kind })); } catch (e) { setError(errorText(e)); }
  };

  const visibleAlerts = (view?.alerts ?? []).filter((a) => includeInfo || locked || a.kind !== "watch-degraded");
  const unverifiedCopy = !!view && view.locked && view.watching && !view.verified;
  if (!view || (visibleAlerts.length === 0 && !unverifiedCopy)) return null;
  return (
    <div className="stack-sm" data-testid="security-alerts" role="alert">
      {unverifiedCopy && (
        <Notice tone="warn" title="Unlock to confirm your security status" icon="alert">
          <span data-testid="alert-unverified-copy">The browser restarted, so the security watch is running from a saved copy it can't verify while the wallet is locked. Any pending key change is shown as one you didn't start until you unlock.</span>
        </Notice>
      )}
      {visibleAlerts.map((a) => {
        const key = a.accountId + a.kind;
        if (a.kind === "foreign-rotation") {
          const t = left(a, now);
          return (
            <Notice key={key} tone="danger" title={a.unconfirmed ? "Key change pending: unlock to confirm it's yours" : "Key change you didn't start"} icon="alert">
              <span data-testid="alert-foreign">{a.label}: {a.unconfirmed ? "a new signing key is pending on chain. The wallet can't confirm it's the rotation you started until you unlock; if you didn't start it, whoever proposed it can take over the account" : "a new signing key that this wallet did not propose is pending on chain"}. If it activates, whoever proposed it controls the account{a.executeAfter === 0 ? <>. It is recorded, but its security delay has not started yet. Cancel it now{locked ? "" : ", then propose your own key rotation"}.</> : t ? <>. It can activate in <b>{t}</b>.</> : "."}</span>
              {locked ? <p className="micro">Unlock to cancel it.</p> : confirm === key ? (
                <div className="stack-sm">
                  <p className="micro">Cancelling signs with one of this account's reserved one-time keys and pays a network fee.</p>
                  <div className="btn-row">
                    <Button variant="ghost" onClick={() => setConfirm(null)}>Back</Button>
                    <Button variant="danger" icon="x" busy={busy === a.accountId} onClick={() => void cancel(a)} data-testid="alert-cancel-confirm">Cancel this rotation</Button>
                  </div>
                </div>
              ) : <Button variant="danger" icon="x" onClick={() => setConfirm(key)} data-testid="alert-cancel">Cancel this rotation</Button>}
            </Notice>
          );
        }
        if (a.kind === "leaf-unverified" && compact) {
          return (
            <button key={key} type="button" className="link strong" data-testid="alert-unverified-short" onClick={() => onOpenNotifications?.()}>
              Couldn't verify recent key use. See notifications
            </button>
          );
        }
        if (a.kind === "leaf-unverified") {
          return (
            <Notice key={key} tone="warn" title="Couldn't verify recent key use" icon="alert">
              <span data-testid="alert-unverified">{a.label}: {a.extraUses > 0 ? <>{a.extraUses} use(s) of this signing key on chain couldn't be matched to this wallet</> : <>the key-use check was incomplete</>}, because the network's transaction history couldn't be read completely. This isn't proof of a problem, and it isn't confirmed safe either. The wallet checks again every few minutes; add a backup RPC in Settings → Advanced Settings if this continues.</span>
            </Notice>
          );
        }
        if (a.kind === "watch-degraded") {
          return (
            <Notice key={key} tone="warn" title="Security check can't reach the network" icon="alert">
              <span data-testid="alert-degraded">{a.label}: the security watch failed {a.extraUses} checks in a row. New key changes or key use elsewhere may go undetected until it can read the chain again. Check your connection and Advanced Settings.</span>
            </Notice>
          );
        }
        return (
          <Notice key={key} tone="danger" title={a.kind === "leaf-burn" ? "Your key may be in use elsewhere" : "Your account's signing key changed"} icon="alert">
            <span data-testid={a.kind === "leaf-burn" ? "alert-burn" : "alert-key-changed"}>
              {a.kind === "leaf-burn"
                ? <>{a.label}: the chain shows {a.extraUses} more use(s) of this signing key than this device signed. Someone else may hold your key and be burning the remaining one-time keys so you cannot cancel a rotation.</>
                : <>{a.label}: the account now trusts a signing key this wallet did not activate.</>}
            </span>
            <ul className="micro">
              <li>Cancel any pending key rotation now, before it can activate.</li>
              <li>Rotate to a fresh key from a clean device, or move your funds to a new account from there.</li>
              <li>Stop using this backup on any device you don't fully trust.</li>
            </ul>
            {!locked && <button type="button" className="link strong" onClick={() => void dismiss(a)} data-testid="alert-dismiss">I understand, dismiss</button>}
          </Notice>
        );
      })}
      {error && /Update PQ Wallet to v1\.2\.1/.test(error) ? (
        <Notice tone="warn" title="Update PQ Wallet to v1.2.1" icon="alert">
          <span data-testid="alert-update-required">{error}</span>
        </Notice>
      ) : error ? <p className="err" role="alert">{error}</p> : null}
    </div>
  );
}
