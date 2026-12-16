import { useCallback, useEffect, useState } from "react";
import type { RotationStepView, RotationView, StateView } from "../../../shared/messages";
import { txUrl } from "../../../shared/constants";
import { shortHash } from "../../../shared/validate";
import { api, errorText, ApiError } from "../../api";
import { Button, Countdown, LeafRing, Notice, Row } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { ScreenHead } from "./Send";

const PHASE_LABEL = { "not-proposed": "No rotation pending", proposed: "Waiting for the security delay", ready: "Ready to activate", "foreign-pending": "Unknown key proposed" } as const;

export function Rotation({ nav, state, onDone }: { nav: Nav; state: StateView; onDone: () => void }) {
  const [view, setView] = useState<RotationView | null>(null);
  const [busy, setBusy] = useState<"rotate" | "cancel" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [step, setStep] = useState<RotationStepView | null>(null);
  const [error, setError] = useState<{ code: string; text: string } | null>(null);
  const load = useCallback(() => api({ type: "getRotation" }).then(setView, (e) => setError({ code: "", text: errorText(e) })), []);
  useEffect(() => { void load(); const t = setInterval(load, 10_000); return () => clearInterval(t); }, [load]);

  const run = async (kind: "rotate" | "cancel") => {
    setBusy(kind);
    setError(null);
    try {
      const r = await api({ type: kind === "rotate" ? "executeRotation" : "cancelRotation" });
      setStep(r);
      setConfirming(false);
      onDone();
    } catch (e) {
      setError({ code: e instanceof ApiError ? e.code : "", text: errorText(e) });
    } finally {
      setBusy(null);
      void load();
    }
  };

  const phase = view?.status.rotation.phase;
  const executeAfter = view?.status.rotation.executeAfter ?? null;
  const deployed = view?.status.deployed ?? false;
  const blocked = !state.backupDone;
  const action =
    phase === "not-proposed" ? { label: "Start key rotation", hint: "Uses one signature from the current key to propose a new 1,024-signature key. The new key can only take over after the 48-hour security delay, and you can cancel until then." }
    : phase === "ready" ? { label: "Activate new key", hint: "Signed by the new key itself. After this the old key can never sign again." }
    : null;

  return (
    <div className="screen stack">
      <ScreenHead title="Key rotation" onBack={() => nav({ name: "home" })} />
      {phase === "foreign-pending" && (
        <Notice tone="danger" title="A key you don't hold was proposed" icon="alert">
          Someone proposed a new signing key for this account. If it wasn't you, your current key may be exposed. Cancel it now: it could take over
          {executeAfter && view ? <> in <Countdown until={executeAfter} chainTime={view.status.rotation.chainTime} /></> : null}. Then move your funds to a fresh account.
        </Notice>
      )}
      {view && (
        <div className="card rot-card" data-testid="rotation-plan">
          <LeafRing used={view.leaf.used} total={view.leaf.total} size={96} />
          <div className="stack-sm">
            <Row k="Used" v={view.leaf.used} mono />
            <Row k="Left" v={view.leaf.remaining} mono />
            <Row k="Status" v={<span className={phase === "foreign-pending" ? "warn-text" : phase === "not-proposed" && !view.leaf.warn ? "ok-text" : "warn-text"} data-testid="rotation-phase">{phase ? PHASE_LABEL[phase] : "…"}</span>} />
            {(phase === "proposed" || phase === "foreign-pending") && executeAfter && <Row k="Activates in" v={<Countdown until={executeAfter} chainTime={view.status.rotation.chainTime} />} />}
          </div>
        </div>
      )}
      {view && phase === "not-proposed" && <p className="micro">{view.leaf.warn ? "Over 90% of the one-time keys are used. Rotate now." : "No rotation is needed yet. Ordinary sends stop at key 1,008; the last 16 are kept for key changes."}</p>}
      {view && !deployed && <Notice tone="info" title="Account not deployed yet">Your first send deploys the account. Key rotation is available after that.</Notice>}
      {view?.backupStale && <Notice tone="warn" title="Back up the new key first" action={<button className="link strong" onClick={() => nav({ name: "backup" })} data-testid="rotation-backup">Update backup →</button>}>A new signing key was prepared. Your backup must contain it before the rotation can go ahead.</Notice>}
      {step && step.phase !== "waiting" && (
        <Notice tone="ok" title={step.phase === "proposed" ? "Rotation proposed" : step.phase === "cancelled" ? "Rotation cancelled" : "New key active"}>
          {step.txHash ? <a href={txUrl(step.txHash)} target="_blank" rel="noopener noreferrer" className="mono">{shortHash(step.txHash)}</a> : "Waiting for inclusion."}
          {step.phase === "finalized" ? " Make a fresh backup now." : null}
        </Notice>
      )}
      {blocked && <Notice tone="danger" title="Backup required">Create an encrypted backup before rotating keys.</Notice>}
      {error && <p className="err" role="alert" data-testid="rotation-error">{error.text}{error.code === "BACKUP_REQUIRED" && <> <button className="link strong" onClick={() => nav({ name: "backup" })}>Back up now →</button></>}</p>}
      <div className="grow" />
      {(phase === "proposed" || phase === "ready" || phase === "foreign-pending") && (
        <Button variant={phase === "foreign-pending" ? "danger" : "ghost"} icon="x" busy={busy === "cancel"} disabled={!!busy} onClick={() => void run("cancel")} data-testid="rotation-cancel">
          {phase === "foreign-pending" ? "Cancel this key change now" : "Cancel rotation"}
        </Button>
      )}
      {action && (confirming ? (
        <div className="stack-sm">
          <Notice tone="warn" title={action.label + "?"}>{action.hint}</Notice>
          <div className="btn-row">
            <Button variant="ghost" onClick={() => setConfirming(false)}>Back</Button>
            <Button icon="refresh" busy={busy === "rotate"} disabled={!!busy} onClick={() => void run("rotate")} data-testid="rotate-confirm">Confirm</Button>
          </div>
        </div>
      ) : (
        <Button variant={view?.leaf.warn || phase === "ready" ? "primary" : "soft"} icon="refresh" disabled={!view || blocked || !deployed || !!busy} onClick={() => setConfirming(true)} data-testid="rotate">{action.label}</Button>
      ))}
    </div>
  );
}
