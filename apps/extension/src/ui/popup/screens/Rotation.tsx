import { useEffect, useState } from "react";
import type { RotationPlanView, StateView } from "../../../shared/messages";
import { txUrl } from "../../../shared/constants";
import { shortHash } from "../../../shared/validate";
import { api, errorText } from "../../api";
import { Button, LeafRing, Notice, Row } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { ScreenHead } from "./Send";

export function Rotation({ nav, state, onDone }: { nav: Nav; state: StateView; onDone: () => void }) {
  const [plan, setPlan] = useState<RotationPlanView | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { api({ type: "planRotation" }).then(setPlan, (e) => setError(errorText(e))); }, [done]);

  const execute = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api({ type: "executeRotation" });
      setDone(r.txHash);
      setConfirming(false);
      onDone();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="screen stack">
      <ScreenHead title="Key rotation" onBack={() => nav({ name: "home" })} />
      {plan && (
        <div className="card rot-card" data-testid="rotation-plan">
          <LeafRing used={plan.used} total={plan.total} size={96} />
          <div className="stack-sm">
            <Row k="Used" v={plan.used} mono />
            <Row k="Remaining" v={plan.remaining} mono />
            <Row k="Status" v={plan.recommended ? <span className="warn-text">Rotate now</span> : <span className="ok-text">Healthy</span>} />
          </div>
        </div>
      )}
      {plan && <p className="micro">{plan.summary}</p>}
      {done && <Notice tone="ok" title="New key active">Rotation transaction <a href={txUrl(done)} target="_blank" rel="noopener noreferrer" className="mono">{shortHash(done)}</a>. Make a fresh backup now.</Notice>}
      {!state.backupDone && <Notice tone="danger" title="Backup required">Create an encrypted backup before rotating keys.</Notice>}
      {error && <p className="err" role="alert">{error}</p>}
      <div className="grow" />
      {confirming ? (
        <div className="stack-sm">
          <Notice tone="warn" title="Rotate signing key?">This uses one signature from the current key and switches the account to a new 1,024-signature key.</Notice>
          <div className="btn-row">
            <Button variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
            <Button icon="refresh" busy={busy} onClick={execute} data-testid="rotate-confirm">Rotate</Button>
          </div>
        </div>
      ) : (
        <Button variant={plan?.recommended ? "primary" : "soft"} icon="refresh" disabled={!plan || !state.backupDone} onClick={() => setConfirming(true)} data-testid="rotate">Rotate signing key</Button>
      )}
    </div>
  );
}
