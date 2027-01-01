import { useCallback, useEffect, useState } from "react";
import type { RotationStepView, RotationView, StateView } from "../../../shared/messages";
import { txUrl } from "../../../shared/constants";
import { shortHash } from "../../../shared/validate";
import { api, errorText, ApiError } from "../../api";
import { Button, Countdown, LeafRing, Notice, Row } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { ScreenHead } from "./Send";
import { FEE_CHANGED_EXPLAINER, LEAF_STATE_EXPLAINER, recoveryLines, RESTORE_ROTATION_TEXT, gasCapLines, PROPOSE_BLOCKED_NOTICE, rotationUrgency, stepHints, stepTitle, stepTone } from "../../copy";

const PHASE_LABEL = {
  "not-proposed": "No rotation pending", proposed: "Waiting for the security delay", ready: "Ready to activate", "foreign-pending": "Unknown key proposed",
  "half-pending": "Proposal stuck: delay not started", "foreign-half-pending": "Unknown key recorded",
} as const;
const FOREIGN = new Set(["foreign-pending", "foreign-half-pending"]);

export function Rotation({ nav, state, onDone }: { nav: Nav; state: StateView; onDone: () => void }) {
  const [view, setView] = useState<RotationView | null>(null);
  const [busy, setBusy] = useState<"rotate" | "cancel" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [step, setStep] = useState<RotationStepView | null>(null);
  const [error, setError] = useState<{ code: string; text: string } | null>(null);
  const [replaceKind, setReplaceKind] = useState<"rotate" | "cancel" | null>(null);
  const [feeKind, setFeeKind] = useState<"rotate" | "cancel" | null>(null);
  const [recovered, setRecovered] = useState<string[] | null>(null);
  const recover = async () => {
    setBusy("rotate"); setError(null);
    try { setRecovered(recoveryLines(await api({ type: "recoverLeafState" }))); } catch (e) { setError({ code: e instanceof ApiError ? e.code : "", text: errorText(e) }); }
    finally { setBusy(null); void load(); }
  };
  const load = useCallback(() => api({ type: "getRotation" }).then(setView, (e) => setError({ code: "", text: errorText(e) })), []);
  useEffect(() => { void load(); const t = setInterval(load, 10_000); return () => clearInterval(t); }, [load]);

  const run = async (kind: "rotate" | "cancel", allowNewLeaf = false) => {
    setBusy(kind);
    setError(null);
    setReplaceKind(null);
    try {
      const r = await api(allowNewLeaf ? { type: kind === "rotate" ? "executeRotation" : "cancelRotation", allowNewLeaf: true } : { type: kind === "rotate" ? "executeRotation" : "cancelRotation" });
      setStep(r);
      setFeeKind(null);
      setConfirming(false);
      onDone();
    } catch (e) {
      const code = e instanceof ApiError ? e.code : "";
      setError({ code, text: errorText(e) });
      if (code === "FEE_CHANGED") setFeeKind(kind);
      if (code === "WALLET_UPDATE_REQUIRED" && state.backupDone) setReplaceKind(kind);
    } finally {
      setBusy(null);
      void load();
    }
  };

  const phase = view?.status.rotation.phase;
  const executeAfter = view?.status.rotation.executeAfter ?? null;
  const deployed = view?.status.deployed ?? false;
  const blocked = !state.backupDone;
  const urgency = view ? rotationUrgency(view.urgency) : null;
  const caps = view?.gasCaps ? gasCapLines(view.gasCaps) : null;
  const capped = error?.code === "ROTATION_GAS_CAPPED" || error?.code === "CANCEL_GAS_CAPPED";
  const action =
    phase === "not-proposed" ? { label: "Start key rotation", hint: "Uses one signature from the current key to propose a new 1,024-signature key. The new key can only take over after the 48-hour security delay, and you can cancel until then." }
    : phase === "ready" ? { label: "Activate new key", hint: "Signed by the new key itself. After this the old key can never sign again." }
    : null;

  return (
    <div className="screen stack">
      <ScreenHead title="Key rotation" onBack={() => nav({ name: "home" })} />
      {phase && FOREIGN.has(phase) && (
        <Notice tone="danger" title="A key you don't hold was proposed" icon="alert">
          Someone proposed a new signing key for this account. If it wasn't you, your current key may be exposed. Cancel it now: it could take over
          {executeAfter && view ? <> in <Countdown until={executeAfter} chainTime={view.status.rotation.chainTime} /></> : phase === "foreign-half-pending" ? " once its security delay starts" : null}. Then move your funds to a fresh account.
        </Notice>
      )}
      {phase === "half-pending" && (
        <Notice tone="warn" title="Your proposal is stuck" icon="alert">
          Your new key was recorded on chain, but the 48-hour security delay never started, so it can't activate. Cancel it, then start the rotation again.
        </Notice>
      )}
      {view && (
        <div className="card rot-card" data-testid="rotation-plan">
          <LeafRing used={view.leaf.used} total={view.leaf.total} size={96} />
          <div className="stack-sm">
            <Row k="Used" v={view.leaf.used} mono />
            <Row k="Ordinary left" v={view.leaf.remaining} mono />
            <Row k="Status" v={<span className={phase && FOREIGN.has(phase) ? "warn-text" : phase === "not-proposed" && !view.leaf.warn ? "ok-text" : "warn-text"} data-testid="rotation-phase">{phase ? PHASE_LABEL[phase] : "…"}</span>} />
            {(phase === "proposed" || phase === "foreign-pending") && executeAfter && <Row k="Activates in" v={<Countdown until={executeAfter} chainTime={view.status.rotation.chainTime} />} />}
            {urgency && <Row k="Keys" v={<span className={urgency.tone === "danger" ? "err-text" : "warn-text"} data-testid="rotation-urgency">{urgency.title}</span>} />}
          </div>
        </div>
      )}
      {urgency && phase === "not-proposed" && (
        <Notice tone={urgency.tone} title={urgency.title} icon="key">
          <span data-testid="rotation-urgency-note">{view!.urgency === "now"
            ? <>Only {view!.leaf.remaining} ordinary one-time keys are left before key 1,008. Start the rotation now: the new key can only take over after the 48-hour security delay.</>
            : <>Over 900 of this key's one-time keys are used. Start a rotation soon so the 48-hour security delay ends before the keys run out.</>}</span>
        </Notice>
      )}
      {view?.proposeBlocked && phase === "not-proposed" && (
        <Notice tone="danger" title="Key rotation blocked for this key" icon="alert">
          <span data-testid="rotation-propose-blocked">{PROPOSE_BLOCKED_NOTICE}</span>
        </Notice>
      )}
      {view && phase === "not-proposed" && !urgency && <p className="micro">No rotation is needed yet. Ordinary sends stop at key 1,008; the last 16 are kept for key changes.</p>}
      {caps && deployed && (
        <section className="card tight stack-sm" data-testid="rotation-gas-caps">
          <span className="eyebrow">Fee limits for key changes</span>
          <Row k="Most a step may cost" v={caps.cap} mono />
          <Row k="Cancel fits up to" v={<span className={caps.cancelFits === false ? "warn-text" : undefined} data-testid="cap-cancel">{caps.cancel}</span>} mono />
          <Row k="Proposal fits up to" v={<span className={caps.proposeFits === false ? "warn-text" : undefined} data-testid="cap-propose">{caps.propose}</span>} mono />
          {caps.now && <Row k="Network fee now" v={caps.now} mono />}
          {(caps.cancelFits === false || caps.proposeFits === false) && <p className="micro warn-text" data-testid="cap-over">The network fee is above what this account allows for {caps.cancelFits === false ? "a cancel" : "a proposal"} right now. Nothing is signed while it is; retry when fees drop.</p>}
        </section>
      )}
      {(view?.leafStateDamaged || error?.code === "LEAF_STATE") && (
        <Notice tone="danger" title="Key records need recovery" icon="alert">
          <span data-testid="rotation-leaf-state">{LEAF_STATE_EXPLAINER}</span>
          <div className="btn-row"><Button variant="soft" busy={busy === "rotate"} disabled={!!busy} onClick={() => void recover()} data-testid="recover-leaf-state">Recover from chain</Button></div>
        </Notice>
      )}
      {(recovered ?? (state.recovery ? recoveryLines(state.recovery) : null))?.length ? (
        <Notice tone="warn" title="Keys skipped for safety" icon="key">
          <span data-testid="rotation-recovery">{(recovered ?? recoveryLines(state.recovery!)).join(" ")}</span>
        </Notice>
      ) : state.restoredDevice || recovered ? (
        <Notice tone="warn" title="Restored on this device" icon="key">
          <span data-testid="rotation-restored">{RESTORE_ROTATION_TEXT}</span>
        </Notice>
      ) : null}
      {error?.code === "WALLET_UPDATE_REQUIRED" && (
        <Notice tone="warn" title="Update PQ Wallet to v1.2.1" icon="alert">
          <span data-testid="rotation-update-required">This key-rotation step was rejected. Update PQ Wallet to v1.2.1. No new one-time key was used during this attempt.</span>
          {replaceKind && (replaceKind === "cancel" || !blocked) && (
            <>
              <span>If this wallet is already on v1.2.1, you can sign one replacement on a new one-time key. The earlier signed step may still land.</span>
              <div className="btn-row">
                <Button variant="danger" busy={!!busy} disabled={!!busy} onClick={() => void run(replaceKind, true)} data-testid="rotation-update-replace">Confirm signing a replacement</Button>
              </div>
            </>
          )}
        </Notice>
      )}
      {feeKind && (
        <Notice tone="warn" title="Sign a new key-rotation step?" icon="alert">
          <span data-testid="rotation-fee-changed">{FEE_CHANGED_EXPLAINER}</span>
          <div className="btn-row">
            <Button variant="ghost" onClick={() => { setFeeKind(null); setError(null); }}>Wait and try later</Button>
            <Button variant="danger" busy={!!busy} disabled={!!busy} onClick={() => void run(feeKind, true)} data-testid="fee-changed-confirm">Confirm signing a new one</Button>
          </div>
        </Notice>
      )}
      {view && !deployed && <Notice tone="info" title="Account not deployed yet">Your first send deploys the account. Key rotation is available after that.</Notice>}
      {view?.backupStale && <Notice tone="warn" title="Back up the new key first" action={<button type="button" className="link strong" onClick={() => nav({ name: "backup" })} data-testid="rotation-backup">Update backup →</button>}>A new signing key was prepared. Your backup must contain it before the rotation can go ahead.</Notice>}
      {step && step.phase !== "waiting" && (
        <Notice tone={stepTone(step)} title={stepTitle(step)}>
          <span data-testid="rotation-step">
            {step.txHash ? <a href={txUrl(step.txHash)} target="_blank" rel="noopener noreferrer" className="mono">{shortHash(step.txHash)}</a> : "Waiting for inclusion."}
            {step.message ? " " + step.message : null}
            {stepHints(step).map((h) => " " + h).join("")}
          </span>
        </Notice>
      )}
      {blocked && <Notice tone="danger" title="Backup required">Create an encrypted backup before rotating keys.</Notice>}
      {error && <p className="err" role="alert" data-testid="rotation-error">{error.text}{error.code === "BACKUP_REQUIRED" && <> <button type="button" className="link strong" onClick={() => nav({ name: "backup" })}>Back up now →</button></>}{capped && caps && <> (a {error.code === "CANCEL_GAS_CAPPED" ? "cancel fits up to " + caps.cancel : "proposal fits up to " + caps.propose}{caps.now ? "; the network fee is " + caps.now + " now" : ""})</>}</p>}
      <div className="grow" />
      {(phase === "proposed" || phase === "ready" || phase === "half-pending" || (phase && FOREIGN.has(phase))) && (
        <Button variant={phase && FOREIGN.has(phase) ? "danger" : phase === "half-pending" ? "primary" : "ghost"} icon="x" busy={busy === "cancel"} disabled={!!busy} onClick={() => void run("cancel")} data-testid="rotation-cancel">
          {phase && FOREIGN.has(phase) ? "Cancel this key change now" : phase === "half-pending" ? "Cancel stuck proposal" : "Cancel rotation"}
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
        <Button variant={view?.leaf.warn || phase === "ready" ? "primary" : "soft"} icon="refresh" disabled={!view || blocked || !deployed || !!busy || !!view.proposeBlocked} onClick={() => setConfirming(true)} data-testid="rotate">{action.label}</Button>
      ))}
    </div>
  );
}
