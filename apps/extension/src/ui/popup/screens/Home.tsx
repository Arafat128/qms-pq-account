import type { AccountView, StateView } from "../../../shared/messages";
import { formatUnits, shortAddress } from "../../../shared/validate";
import { Icon } from "../../components/Icon";
import { CopyButton, LeafRing, Notice } from "../../components/ui";
import type { Nav } from "../PopupApp";

export function Home({ view, state, nav }: { view: AccountView | null; state: StateView; nav: Nav }) {
  const leaf = view?.leaf;
  return (
    <div className="screen stack">
      <section className="balance-card">
        <div className="bc-head">
          <span className="eyebrow">Balance</span>
          <span className="chip"><Icon name="atom" size={13} />Post-quantum</span>
        </div>
        <div className="balance" data-testid="balance">
          {view ? (view.balanceWei === null ? <span className="muted">Unavailable</span> : <>{formatUnits(BigInt(view.balanceWei), 4)}<span className="unit">QMS</span></>) : <span className="skeleton" />}
        </div>
        <div className="addr-row">
          <span className="mono addr" title={view?.address}>{view ? shortAddress(view.address) : "…"}</span>
          {view && <CopyButton value={view.address} compact label="Copy address" />}
          <button className="copy compact" onClick={() => nav({ name: "receive" })} aria-label="Show QR code"><Icon name="qr" size={15} /></button>
        </div>
        <div className="actions">
          <button className="action" onClick={() => nav({ name: "send" })} data-testid="go-send"><span><Icon name="send" /></span>Send</button>
          <button className="action" onClick={() => nav({ name: "receive" })} data-testid="go-receive"><span><Icon name="receive" /></span>Receive</button>
          <button className="action" onClick={() => nav({ name: "backup" })} data-testid="go-backup"><span><Icon name="shield" /></span>Backup</button>
        </div>
      </section>

      {!state.backupDone && (
        <Notice tone="danger" title="Back up your wallet" icon="shield">
          Your encrypted backup is the only way to recover this wallet. Sending is locked until you make one.
          <button className="link strong" onClick={() => nav({ name: "backup" })}>Back up now →</button>
        </Notice>
      )}

      {state.backupDone && state.backupStale && (
        <Notice tone="warn" title="Backup out of date" icon="shield" action={<button className="link strong" onClick={() => nav({ name: "backup" })}>Update backup →</button>}>
          You added an account or rotated a key since your last backup. Older backups can't restore it.
        </Notice>
      )}

      {leaf?.warn && (
        <Notice tone="warn" title="Signing keys running low" icon="key" action={<button className="link strong" onClick={() => nav({ name: "rotation" })} data-testid="rotate-cta">Rotate key →</button>}>
          {leaf.total - leaf.used} of {leaf.total} one-time signatures left. Rotate to a fresh key before they run out.
        </Notice>
      )}

      <section className="card leaf-card" data-testid="leaf-card">
        {leaf ? <LeafRing used={leaf.used} total={leaf.total} /> : <span className="skeleton ring-skel" />}
        <div className="leaf-text">
          <strong>One-time signing keys</strong>
          <p>Each transaction uses one LMS key that can never sign again. {leaf ? <><b>{leaf.total - leaf.used}</b> remaining.</> : null}</p>
          <div className="bar"><div style={{ width: leaf ? `${(leaf.used / leaf.total) * 100}%` : "0%" }} className={leaf?.warn ? "warn" : ""} /></div>
          <button className="link" onClick={() => nav({ name: "rotation" })}>Key rotation</button>
        </div>
      </section>

      <div className="foot-note"><Icon name="lock" size={13} />Auto-locks after {state.autoLockMinutes} min idle</div>
    </div>
  );
}
