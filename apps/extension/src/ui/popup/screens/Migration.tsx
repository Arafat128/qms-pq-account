import { useCallback, useEffect, useState } from "react";
import type { MigrationView } from "../../../shared/messages";
import { formatUnits, shortAddress } from "../../../shared/validate";
import { api, errorText } from "../../api";
import { Button } from "../../components/ui";
import type { Nav } from "../PopupApp";

export function Migration({ nav }: { nav: Nav }) {
  const [view, setView] = useState<MigrationView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"start" | string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try { setView(await api({ type: "getMigration" })); }
    catch (e) { setError(errorText(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (kind: "start" | string) => {
    setBusy(kind);
    setError(null);
    try {
      const next = kind === "start"
        ? await api({ type: "startMigration", confirm: true, ...(view?.reuseCandidate ? { confirmReuse: true as const } : {}) })
        : await api({ type: "migrateStep", assetId: kind, confirm: true });
      setView(next);
      setConfirm(null);
    } catch (e) {
      setError(errorText(e));
      await load();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="screen stack" data-testid="migration-screen">
      <div className="screen-head"><h2>Move to v2.4</h2></div>
      <p className="micro">Each fund movement needs your own post-quantum signature. Nothing moves automatically. A one-time LMS leaf is never reused.</p>
      <p className="micro" data-testid="migration-token-cap">The new v2.4 account starts with each token cap at 0. Moved tokens cannot leave until you switch to that account, set a cap, and wait out the delay. <button type="button" className="link" onClick={() => nav({ name: "tokenPolicy" })}>Open token policy</button></p>
      {view && (
        <>
          <ol className="stack" data-testid="migration-steps">
            {view.steps.map((s) => <li key={s} className="micro">{s}</li>)}
          </ol>
          <div className="card tight stack" data-testid="migration-from">
            <span className="field-label">Current account ({view.fromVersion})</span>
            <span className="mono">{shortAddress(view.fromAddress)}</span>
            {view.toAddress && <span className="micro">New v2.4 account {shortAddress(view.toAddress)}</span>}
          </div>
          {!view.factoryReady && (
            <p className="micro" data-testid="migration-unavailable">The guided move opens when the v2.4 factory is available. Your v2.2 account keeps working.</p>
          )}
          {view.lastError && <p className="err" role="alert" data-testid="migration-error">{view.lastError}. Resume the remaining steps when you are ready.</p>}
          {view.status !== "idle" && view.remaining.length > 0 && (
            <p className="micro" data-testid="migration-resume">Partial move: {view.remaining.length} step{view.remaining.length === 1 ? "" : "s"} left. Resume below.</p>
          )}
          <ul className="stack" data-testid="migration-assets">
            {view.assets.map((a) => (
              <li key={a.id} className="card tight">
                <strong>{a.symbol}</strong>
                <span className="mono muted">{a.kind === "deploy" ? "deploy" : a.kind === "seed" && !a.done && a.seedShortfall ? "Needs " + formatUnits(BigInt(a.seedShortfall.requiredWei), 18) + " QMS" : a.amountWei}</span>
                {a.kind === "seed" && !a.done && a.seedShortfall && (
                  <span className="micro" data-testid="migration-seed-needed">This account needs {formatUnits(BigInt(a.seedShortfall.requiredWei), 18)} QMS to start the move: {formatUnits(BigInt(a.seedShortfall.seedWei), 18)} QMS to seed the v2.4 deploy, plus {formatUnits(BigInt(a.seedShortfall.reserveWei), 18)} QMS kept as the reserve. Network fees can make the amount needed higher.</span>
                )}
                {a.done ? <span className="micro">Done</span> : view.toId && view.factoryReady && (
                  confirm === a.id ? (
                    <div className="btn-row">
                      <Button variant="ghost" onClick={() => setConfirm(null)}>Back</Button>
                      <Button disabled={!!busy} onClick={() => void run(a.id)} data-testid={`migration-confirm-${a.id}`}>Sign and move</Button>
                    </div>
                  ) : (
                    <Button variant="soft" disabled={!!busy} onClick={() => setConfirm(a.id)} data-testid={`migration-step-${a.id}`}>Review {a.symbol}</Button>
                  )
                )}
              </li>
            ))}
          </ul>
          {view.factoryReady && !view.toId && (
            confirm === "start" ? (
              <div className="btn-row" data-testid="migration-start-confirm">
                <Button variant="ghost" onClick={() => setConfirm(null)}>Back</Button>
                <Button disabled={!!busy} onClick={() => void run("start")} data-testid="migration-start">{view.reuseCandidate ? "Reuse existing v2.4 account" : "Create v2.4 account"}</Button>
              </div>
            ) : (
              <Button onClick={() => setConfirm("start")} data-testid="migration-begin">Start guided move</Button>
            )
          )}
          {view.factoryReady && !view.toId && view.reuseCandidate && confirm === "start" && (
            <p className="micro" data-testid="migration-reuse-confirm">An existing v2.4 account named {view.reuseCandidate.label} can be reused for this move. Confirm reuse before linking it. Nothing is created until you confirm.</p>
          )}
          {view.status === "done" && <p className="micro" data-testid="migration-done">Move complete. Use the new v2.4 account for new sends.</p>}
        </>
      )}
      {error && <p className="err" role="alert">{error}</p>}
      <button type="button" className="link" onClick={() => nav({ name: "accounts" })}>Back to accounts</button>
    </div>
  );
}
