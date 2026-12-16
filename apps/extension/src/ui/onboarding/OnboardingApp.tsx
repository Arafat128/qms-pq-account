import { useEffect, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from "react";
import type { StateView } from "../../shared/messages";
import { isAcceptablePassphrase } from "../../shared/passphrase";
import { MIN_PASSPHRASE_LENGTH } from "../../shared/constants";
import { api, errorText } from "../api";
import { useActivityPing } from "../hooks";
import { Icon, type IconName } from "../components/Icon";
import { Logo } from "../components/Logo";
import { Button, KdfBar, Notice, PassInput, StrengthMeter } from "../components/ui";

type Step = "welcome" | "create" | "backup" | "done" | "restore";
const INITIAL_HASH = location.hash.replace("#", "");

function initialStep(s: StateView): Step {
  const hash = INITIAL_HASH;
  if (hash === "restore") return "restore";
  if (!s.hasVault) return "welcome";
  if (hash === "backup" || !s.backupDone) return "backup";
  return "done";
}

export function OnboardingApp() {
  const [state, setState] = useState<StateView | null>(null);
  const [step, setStep] = useState<Step>("welcome");
  useEffect(() => {
    api({ type: "getState" }).then((s) => { setState(s); setStep(initialStep(s)); }, () => undefined);
    const t = setInterval(() => api({ type: "getState" }).then(setState, () => undefined), 2000);
    return () => clearInterval(t);
  }, []);
  useActivityPing(!!state && !state.locked);
  const loaded = state !== null;
  useEffect(() => { if (loaded) history.replaceState(null, "", step === "welcome" ? location.pathname : `#${step}`); }, [step, loaded]);

  if (!state) return <div className="page-wrap center"><Logo size={64} spin /></div>;
  const progress = step === "create" ? 1 : step === "backup" ? 2 : step === "done" ? 3 : 0;

  return (
    <div className="page-wrap">
      <div className="backdrop" aria-hidden="true"><span className="orb a" /><span className="orb b" /><span className="lattice" /></div>
      <header className="page-top">
        <div className="brand"><Logo size={34} /><span>QMS Quantum Wallet</span></div>
        <span className="net-pill"><i className="dot" />QMS Testnet 2</span>
      </header>
      <main className="page-main">
        {progress > 0 && <Stepper current={progress} />}
        <div className="panel" key={step}>
          {step === "welcome" && <Welcome onCreate={() => setStep("create")} onRestore={() => setStep("restore")} />}
          {step === "create" && <Create progress={state.kdfProgress} onBack={() => setStep("welcome")} onCreated={(s) => { setState(s); setStep("backup"); }} />}
          {step === "backup" && <BackupStep state={state} onState={setState} onDone={(s) => { setState(s); setStep("done"); }} />}
          {step === "done" && <Done minutes={state.autoLockMinutes} />}
          {step === "restore" && <Restore state={state} onBack={() => setStep(state.hasVault ? "done" : "welcome")} onRestored={(s) => { setState(s); setStep("done"); }} />}
        </div>
      </main>
      <footer className="page-foot">Testnet software. Signatures are verified on-chain by your own smart account.</footer>
    </div>
  );
}

function Stepper({ current }: { current: number }) {
  const steps = ["Passphrase", "Encrypted backup", "Ready"];
  return (
    <ol className="stepper">
      {steps.map((s, i) => (
        <li key={s} className={i + 1 < current ? "done" : i + 1 === current ? "on" : ""}>
          <span className="step-dot">{i + 1 < current ? <Icon name="check" size={13} /> : i + 1}</span>
          <span>{s}</span>
        </li>
      ))}
    </ol>
  );
}

function Feature({ icon, title, children }: { icon: IconName; title: string; children: ReactNode }) {
  return (
    <div className="feature">
      <span className="feature-icon"><Icon name={icon} size={20} /></span>
      <strong>{title}</strong>
      <p>{children}</p>
    </div>
  );
}

function Welcome({ onCreate, onRestore }: { onCreate: () => void; onRestore: () => void }) {
  return (
    <div className="welcome" data-testid="welcome">
      <div className="hero-logo"><Logo size={92} spin /></div>
      <h1 className="display">A wallet built for<br /><span className="grad-text">the quantum era</span></h1>
      <p className="lead wide">Every transaction is signed with LMS, a hash-based post-quantum signature, and checked on-chain by your own smart account on QMS. No ECDSA key exists that a quantum computer could break.</p>
      <div className="features">
        <Feature icon="atom" title="Post-quantum signatures">1,024 one-time LMS keys per account, tracked so none is ever used twice.</Feature>
        <Feature icon="lock" title="Encrypted on this device">Keys stay encrypted on this device and are only decrypted while unlocked. It auto-locks when idle.</Feature>
        <Feature icon="globeOff" title="No website access">This version exposes nothing to web pages, so phishing sites have nothing to talk to.</Feature>
      </div>
      <div className="cta-row">
        <Button icon="plus" onClick={onCreate} data-testid="start-create">Create a new wallet</Button>
        <Button variant="ghost" icon="upload" onClick={onRestore} data-testid="start-restore">Restore from backup</Button>
      </div>
    </div>
  );
}

function Checklist({ items }: { items: [boolean, string][] }) {
  return (
    <ul className="checklist">
      {items.map(([ok, text]) => <li key={text} className={ok ? "ok" : ""}><Icon name={ok ? "check" : "x"} size={14} />{text}</li>)}
    </ul>
  );
}

function Create({ onBack, onCreated, progress }: { onBack: () => void; onCreated: (s: StateView) => void; progress: number | null }) {
  const [pass, setPass] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const strong = isAcceptablePassphrase(pass);
  const match = pass.length > 0 && pass === confirm;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!strong || !match) return;
    setBusy(true);
    setError(null);
    try {
      const s = await api({ type: "createVault", passphrase: pass });
      setPass(""); setConfirm("");
      onCreated(s);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <form className="stack" onSubmit={submit} data-testid="create">
      <h2 className="h2">Create your passphrase</h2>
      <p className="lead">It encrypts your keys on this device and unlocks the wallet. Nobody can reset it for you.</p>
      <PassInput label="Passphrase" value={pass} onChange={setPass} autoFocus testId="create-pass" placeholder="Four or more random words work well" />
      <StrengthMeter value={pass} />
      <PassInput label="Confirm passphrase" value={confirm} onChange={setConfirm} testId="create-confirm" />
      {busy && <KdfBar value={progress} />}
      <Checklist items={[[pass.length >= MIN_PASSPHRASE_LENGTH, `At least ${MIN_PASSPHRASE_LENGTH} characters`], [strong, "Rated Strong or better"], [match, "Both entries match"]]} />
      {error && <p className="err" role="alert">{error}</p>}
      <div className="btn-row">
        <Button type="button" variant="ghost" icon="back" onClick={onBack}>Back</Button>
        <Button type="submit" icon="lock" busy={busy} disabled={!strong || !match} data-testid="create-submit">{busy ? "Encrypting vault…" : "Create wallet"}</Button>
      </div>
    </form>
  );
}

function InlineUnlock({ onState }: { onState: (s: StateView) => void }) {
  const [pass, setPass] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try { onState(await api({ type: "unlock", passphrase: pass })); setPass(""); } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  return (
    <form className="stack" onSubmit={submit}>
      <Notice tone="info" title="Unlock to continue">Enter your wallet passphrase.</Notice>
      <PassInput label="Wallet passphrase" value={pass} onChange={setPass} autoFocus testId="inline-unlock-pass" />
      {error && <p className="err" role="alert">{error}</p>}
      <Button type="submit" icon="unlock" busy={busy} disabled={!pass} data-testid="inline-unlock">Unlock</Button>
    </form>
  );
}

function download(text: string, filename: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function BackupStep({ state, onState, onDone }: { state: StateView; onState: (s: StateView) => void; onDone: (s: StateView) => void }) {
  const [pass, setPass] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const strong = isAcceptablePassphrase(pass);
  const match = pass.length > 0 && pass === confirm;

  if (state.locked) return <div className="stack"><h2 className="h2">Encrypted backup</h2><InlineUnlock onState={onState} /></div>;

  const exportNow = async () => {
    setBusy(true);
    setError(null);
    try {
      const b = await api({ type: "exportBackup", passphrase: pass });
      download(b.blob, b.filename);
      setSaved(b.filename);
      setPass(""); setConfirm("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const finish = async () => {
    setBusy(true);
    try { onDone(await api({ type: "confirmBackup" })); } catch (err) { setError(errorText(err)); setBusy(false); }
  };

  return (
    <div className="stack" data-testid="backup">
      <div className="backup-hero">
        <span className="shield-big"><Icon name="shield" size={34} /></span>
        <div>
          <h2 className="h2">Back up your wallet now</h2>
          <p className="lead">This step is required before you can send.</p>
        </div>
      </div>
      <Notice tone="danger" title="This file is your only way back in">
        There is no seed phrase, no guardian and no support desk. If this browser or computer is lost and you don't have this encrypted file and its passphrase, your funds are gone for good.
      </Notice>
      {!saved ? (
        <>
          <PassInput label="Backup passphrase" value={pass} onChange={setPass} testId="backup-pass" placeholder="You can reuse your wallet passphrase" />
          <StrengthMeter value={pass} />
          <PassInput label="Confirm backup passphrase" value={confirm} onChange={setConfirm} testId="backup-confirm" />
          {error && <p className="err" role="alert">{error}</p>}
          {busy && <KdfBar value={state.kdfProgress} />}
          <Button icon="download" busy={busy} disabled={!strong || !match} onClick={exportNow} data-testid="backup-download">Download encrypted backup</Button>
          <p className="micro">The file is encrypted with this passphrase before it's saved.</p>
        </>
      ) : (
        <>
          <Notice tone="ok" title="Backup downloaded"><span className="mono">{saved}</span></Notice>
          <label className="check big"><input type="checkbox" checked={offline} onChange={(e) => setOffline(e.target.checked)} data-testid="ack-offline" /><span>I moved a copy somewhere off this computer (USB drive, another device or encrypted cloud storage).</span></label>
          <label className="check big"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} data-testid="ack-remember" /><span>I'll remember the backup passphrase. Without it the file can't be opened.</span></label>
          {error && <p className="err" role="alert">{error}</p>}
          <div className="btn-row">
            <Button variant="ghost" icon="download" onClick={() => setSaved(null)}>Make another</Button>
            <Button icon="shieldCheck" busy={busy} disabled={!offline || !remember} onClick={finish} data-testid="backup-finish">Finish backup</Button>
          </div>
        </>
      )}
    </div>
  );
}

function Done({ minutes }: { minutes: number }) {
  return (
    <div className="stack done-step" data-testid="done">
      <div className="success-badge xl"><Icon name="check" size={44} /></div>
      <h2 className="h2 center-text">Your quantum-safe wallet is ready</h2>
      <p className="lead center-text">Open it from the QMS icon in your browser toolbar. Pin it from the extensions menu so it's one click away.</p>
      <div className="tips">
        <div><Icon name="lock" size={16} />Auto-locks after {minutes} {minutes === 1 ? "minute" : "minutes"} idle. Change it in Settings.</div>
        <div><Icon name="key" size={16} />Each send uses one of 1,024 one-time keys. The wallet warns you well before they run out.</div>
        <div><Icon name="shield" size={16} />Make a fresh backup after you add accounts or rotate a key.</div>
      </div>
      <Button variant="soft" onClick={() => window.close()}>Close this tab</Button>
    </div>
  );
}

function Restore({ state, onBack, onRestored }: { state: StateView; onBack: () => void; onRestored: (s: StateView) => void }) {
  const [blob, setBlob] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [pass, setPass] = useState("");
  const [replaceOk, setReplaceOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const merging = state.hasVault;

  const readFile = async (f: File | undefined) => {
    setError(null);
    if (!f) return;
    if (f.size > 1_000_000) { setError("That file is too large to be a wallet backup"); return; }
    setBlob(await f.text());
    setName(f.name);
  };
  const onDrop = (e: DragEvent) => { e.preventDefault(); setDrag(false); void readFile(e.dataTransfer.files[0]); };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!blob) return;
    setBusy(true);
    setError(null);
    try {
      const s = await api({ type: "importBackup", blob, passphrase: pass, merge: merging });
      setPass("");
      onRestored(s);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <form className="stack" onSubmit={submit} data-testid="restore">
      <h2 className="h2">Restore from backup</h2>
      <p className="lead">{merging ? "Choose a backup file and enter its passphrase. Its accounts are added to this wallet; nothing here is removed, and your current passphrase stays the same." : "Choose your encrypted backup file and enter its passphrase. The wallet will use that passphrase to unlock from now on."}</p>
      {merging && (state.locked || !state.backupDone || state.backupStale) && (
        <Notice tone="danger" title="Back up this wallet first">Unlock this wallet and download a current backup before adding another one.</Notice>
      )}
      <Notice tone="warn" title="One device at a time" icon="alert">
        After restoring, stop signing on any other device that has this backup. Two devices signing with the same one-time keys can reuse a key. The wallet starts this copy on fresh random keys to make that unlikely, but it can't rule it out.
        <label className="check"><input type="checkbox" checked={replaceOk} onChange={(e) => setReplaceOk(e.target.checked)} data-testid="restore-ack" /><span>I'll use only this device</span></label>
      </Notice>
      <div className={`drop ${drag ? "drag" : ""} ${blob ? "has" : ""}`} onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={onDrop} onClick={() => input.current?.click()} role="button" tabIndex={0}>
        <Icon name={blob ? "file" : "upload"} size={26} />
        <strong>{blob ? name : "Drop your backup file here"}</strong>
        <span className="muted">{blob ? "Click to choose a different file" : "or click to browse (.json)"}</span>
        <input ref={input} type="file" accept="application/json,.json" hidden onChange={(e) => void readFile(e.target.files?.[0])} data-testid="restore-file" />
      </div>
      <PassInput label="Backup passphrase" value={pass} onChange={(v) => { setPass(v); setError(null); }} testId="restore-pass" />
      {busy && <KdfBar value={state.kdfProgress} />}
      {error && <p className="err" role="alert" data-testid="restore-error">{error}</p>}
      <div className="btn-row">
        <Button type="button" variant="ghost" icon="back" onClick={onBack}>Back</Button>
        <Button type="submit" icon="upload" busy={busy} disabled={!blob || !pass || !replaceOk || (merging && (state.locked || !state.backupDone || state.backupStale))} data-testid="restore-submit">{merging ? "Add backup" : "Restore wallet"}</Button>
      </div>
    </form>
  );
}
