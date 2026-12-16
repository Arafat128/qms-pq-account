import { useCallback, useEffect, useState } from "react";
import type { ForeignLeafView } from "../../../shared/messages";
import { api, errorText } from "../../api";
import { Button, Notice, toast } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { ScreenHead } from "./Send";
import { FOREIGN_ACK_CHECK, FOREIGN_ACK_EXPLAINER, RPC_DISAGREE_TEXT, foreignSlotsText } from "../../copy";

/**
 * R5-1: key uses on chain that this wallet didn't sign. Ordinary sends stay paused until the owner either rotates the key
 * (always available) or confirms, after an explanation and an explicit check, that the uses came from their own other
 * device, now wiped.
 */
export function ForeignSigner({ nav }: { nav: Nav }) {
  const [alert, setAlert] = useState<ForeignLeafView | null>(null);
  const [step, setStep] = useState<"view" | "confirm" | "busy">("view");
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api({ type: "getForeignLeafAlert" }).then(setAlert, (e) => setError(errorText(e))), []);
  useEffect(() => { void load(); }, [load]);

  const acknowledge = async () => {
    if (!alert) return;
    setStep("busy"); setError(null);
    try {
      const r = await api({ type: "acknowledgeForeignLeaves", leaves: pending, confirm: true });
      toast(r.cleared === 1 ? "1 key use confirmed as yours" : r.cleared + " key uses confirmed as yours");
      setStep("view"); setChecked(false);
    } catch (e) { setError(errorText(e)); setStep("confirm"); }
    void load();
  };

  const flagged = alert?.flagged ?? [];
  const unverified = alert?.unverified ?? [];
  const pending = [...new Set([...flagged, ...unverified])].sort((a, b) => a - b);
  return (
    <div className="screen stack" data-testid="foreign-screen">
      <ScreenHead title="Security review" onBack={() => nav({ name: "home" })} />
      {alert?.rpcDisagreement && (
        <Notice tone="warn" title="Network sources disagree" icon="alert">
          <span data-testid="foreign-rpc-disagree">{RPC_DISAGREE_TEXT} Nothing was signed. Try again later; adding a backup RPC in Settings lets the wallet compare its sources.</span>
        </Notice>
      )}
      {unverified.length > 0 && (
        <Notice tone="warn" title="Sends paused: key use not verified" icon="alert">
          <span data-testid="foreign-unverified">The wallet couldn't confirm who used {foreignSlotsText(unverified)} of this account's key. This isn't proof of a problem, but it isn't confirmed safe either. Check again later, or confirm below only if you know it was your own send.</span>
          {flagged.length === 0 && step === "view" && <div className="btn-row"><Button variant="soft" onClick={() => setStep("confirm")} data-testid="foreign-ack-unverified">Review and confirm</Button></div>}
        </Notice>
      )}
      {unverified.length > 0 && flagged.length === 0 && step !== "view" && (
        <section className="card tight stack-sm">
          <label className="check" data-testid="foreign-ack-check">
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
            <span>I checked {foreignSlotsText(unverified)} and every one was my own transaction.</span>
          </label>
          <div className="btn-row">
            <Button variant="ghost" onClick={() => { setStep("view"); setChecked(false); }}>Back</Button>
            <Button variant="danger" busy={step === "busy"} disabled={!checked || step === "busy"} onClick={() => void acknowledge()} data-testid="foreign-ack-confirm">Confirm and resume sends</Button>
          </div>
        </section>
      )}
      {alert && flagged.length === 0 && unverified.length === 0 && !alert.rpcDisagreement && (
        <Notice tone="ok" title="No unexplained key use">
          <span data-testid="foreign-none">Every use of this account's signing key on chain is explained. Ordinary sends are not paused.</span>
        </Notice>
      )}
      {flagged.length > 0 && (
        <>
          <Notice tone="danger" title="Your key was used by a transaction this wallet didn't sign" icon="alert">
            <span data-testid="foreign-flagged">The chain shows {foreignSlotsText(flagged)} of this account's key used by a transaction this wallet didn't sign. Someone else may hold your key.</span>
            <ul className="micro">
              <li>Ordinary sends are paused, so two signers can't reuse the same one-time key. Nothing was signed.</li>
              <li>Key rotation, and cancelling a key change, still work.</li>
            </ul>
          </Notice>
          <Button icon="refresh" onClick={() => nav({ name: "rotation" })} data-testid="foreign-rotate">Rotate to a new key</Button>
          <section className="card tight stack-sm">
            <span className="eyebrow">Was it your other device?</span>
            <p className="micro" data-testid="foreign-explainer">{FOREIGN_ACK_EXPLAINER}</p>
            {step === "view" ? (
              <Button variant="soft" onClick={() => setStep("confirm")} data-testid="foreign-ack">It was my other device</Button>
            ) : (
              <div className="stack-sm">
                <label className="check" data-testid="foreign-ack-check">
                  <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
                  <span>{FOREIGN_ACK_CHECK}</span>
                </label>
                <div className="btn-row">
                  <Button variant="ghost" onClick={() => { setStep("view"); setChecked(false); }}>Back</Button>
                  <Button variant="danger" busy={step === "busy"} disabled={!checked || step === "busy"} onClick={() => void acknowledge()} data-testid="foreign-ack-confirm">Confirm and resume sends</Button>
                </div>
              </div>
            )}
          </section>
        </>
      )}
      {error && <p className="err" role="alert" data-testid="foreign-error">{error}</p>}
    </div>
  );
}
