import { useState, type FormEvent } from "react";
import type { AccountView, StateView } from "../../../shared/messages";
import { api, errorText, openFullPage } from "../../api";
import { Icon } from "../../components/Icon";
import { RecoveryWordsCard } from "../../components/RecoveryPhrase";
import { Button, KdfBar, Notice, PassInput } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { ScreenHead } from "./Send";

export function Backup({ state, nav, view }: { state: StateView; nav: Nav; view?: AccountView | null }) {
  const [asking, setAsking] = useState(false);
  const [pass, setPass] = useState("");
  const [words, setWords] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reveal = async (e: FormEvent) => {
    e.preventDefault();
    if (!pass || busy) return;
    setBusy(true); setError(null);
    try { const r = await api({ type: "revealRecoveryPhrase", password: pass }); setPass(""); setBusy(false); setWords(r.words); setAsking(false); } catch (err) { setError(errorText(err)); setBusy(false); }
  };

  return (
    <div className="screen stack">
      <ScreenHead title="Backup & recovery" onBack={() => nav({ name: "home" })} />
      <div className={"backup-status " + (!state.backupDone ? "bad" : state.backupStale ? "stale" : "ok")} data-testid="backup-status">
        <Icon name={state.backupDone && !state.backupStale ? "shieldCheck" : "alert"} size={26} />
        <div>
          <strong>{!state.backupDone ? "No backup yet" : state.backupStale ? "Backup out of date" : "Encrypted backup is current"}</strong>
          <span>{state.backupDone && state.backupAt ? "Last backup " + new Date(state.backupAt).toLocaleString() : "Sending stays locked until you back up."}</span>
        </div>
      </div>
      <Notice tone="warn" title="Backup file + 12-word recovery phrase">
        Together they restore this wallet. Keep the file somewhere off this computer and the 12 words on paper. Nobody can recover them for you.
      </Notice>
      <Button icon="download" onClick={() => openFullPage("#backup")} data-testid="open-backup">{state.backupDone ? "Create a new backup" : "Create encrypted backup"}</Button>
      {state.hasRecoveryPhrase && !words && !asking && (
        <Button variant="soft" icon="key" onClick={() => setAsking(true)} data-testid="show-phrase">Show recovery phrase</Button>
      )}
      {asking && !words && (
        <form className="card tight stack-sm" onSubmit={reveal} data-testid="reveal-phrase">
          <PassInput label="Enter your password" value={pass} onChange={setPass} autoFocus testId="reveal-pass" />
          <KdfBar active={busy} />
          {error && <p className="err" role="alert">{error}</p>}
          <div className="btn-row">
            <Button variant="ghost" onClick={() => { setAsking(false); setPass(""); setError(null); }}>Cancel</Button>
            <Button type="submit" icon="eye" busy={busy} disabled={!pass} data-testid="reveal-submit">Show</Button>
          </div>
        </form>
      )}
      {words && (
        <>
          <RecoveryWordsCard words={words} />
          <Button variant="ghost" icon="eyeOff" onClick={() => setWords(null)} data-testid="hide-phrase">Hide recovery phrase</Button>
        </>
      )}
      {state.hasVault && !state.locked && view && view.id === state.activeAccountId && view.status && !view.status.keyHeld && (
        <Button variant="ghost" icon="upload" onClick={() => openFullPage("#restore")} data-testid="backup-missing-key-restore">Restore from a backup file</Button>
      )}
      <p className="micro">Backups open in a full tab so nothing closes while the file saves. After a key rotation, make a fresh backup.</p>
    </div>
  );
}
