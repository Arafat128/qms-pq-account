import type { StateView } from "../../../shared/messages";
import { openFullPage } from "../../api";
import { Icon } from "../../components/Icon";
import { Button, Notice } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { ScreenHead } from "./Send";

export function Backup({ state, nav }: { state: StateView; nav: Nav }) {
  return (
    <div className="screen stack">
      <ScreenHead title="Backup & recovery" onBack={() => nav({ name: "home" })} />
      <div className={`backup-status ${!state.backupDone ? "bad" : state.backupStale ? "stale" : "ok"}`} data-testid="backup-status">
        <Icon name={state.backupDone && !state.backupStale ? "shieldCheck" : "alert"} size={26} />
        <div>
          <strong>{!state.backupDone ? "No backup yet" : state.backupStale ? "Backup out of date" : "Encrypted backup is current"}</strong>
          <span>{state.backupDone && state.backupAt ? `Last backup ${new Date(state.backupAt).toLocaleString()}` : "Sending stays locked until you back up."}</span>
        </div>
      </div>
      <Notice tone="warn" title="Your backup is the only recovery method">
        No seed phrase, no guardians, no support desk. Keep the file somewhere off this computer and remember its passphrase.
      </Notice>
      <Button icon="download" onClick={() => openFullPage("#backup")} data-testid="open-backup">{state.backupDone ? "Create a new backup" : "Create encrypted backup"}</Button>
      <Button variant="ghost" icon="upload" onClick={() => openFullPage("#restore")}>Restore from a backup file</Button>
      <p className="micro">Backups open in a full tab so nothing closes while the file saves. After a key rotation, make a fresh backup.</p>
    </div>
  );
}
