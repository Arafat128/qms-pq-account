import { useState, type FormEvent } from "react";
import type { StateView } from "../../../shared/messages";
import { api, errorText, openFullPage } from "../../api";
import { Logo } from "../../components/Logo";
import { Button, KdfBar, PassInput } from "../../components/ui";
import { SecurityAlerts } from "../../components/SecurityAlerts";
import { useNow } from "../../hooks";

export function Unlock({ state, onUnlocked }: { state: StateView; onUnlocked: (s: StateView) => void }) {
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = useNow();
  const wait = Math.max(0, Math.ceil((state.unlockRetryAt - now) / 1000));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pass || busy || wait) return;
    setBusy(true);
    setError(null);
    try {
      const s = await api({ type: "unlock", password: pass });
      setPass("");
      onUnlocked(s);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="app center unlock screen" onSubmit={submit}>
      <div className="glow" />
      <div className="w100"><SecurityAlerts locked /></div>
      <Logo size={76} spin />
      <h1 className="title">Welcome back</h1>
      <p className="lead">Enter your password to unlock.</p>
      <div className="stack w100">
        <PassInput label="Password" value={pass} onChange={setPass} autoFocus testId="unlock-pass" />
        {error && <p className="err" role="alert" data-testid="unlock-error">{error}</p>}
        <KdfBar active={busy} />
        {wait > 0 && <p className="err">Too many attempts. Try again in {wait}s.</p>}
        <Button type="submit" icon="unlock" busy={busy} disabled={!pass || wait > 0} data-testid="unlock">Unlock</Button>
      </div>
      <button type="button" className="link" onClick={() => openFullPage("#restore")}>Forgot your password? Restore with your backup file and 12-word recovery phrase</button>
    </form>
  );
}
