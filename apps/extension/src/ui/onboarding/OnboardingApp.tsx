import { useEffect, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from "react";
import type { StateView } from "../../shared/messages";
import { isAcceptablePassword } from "../../shared/passphrase";
import { MIN_PASSWORD_LENGTH } from "../../shared/constants";
import { api, errorText } from "../api";
import { useActivityPing } from "../hooks";
import { Icon, type IconName } from "../components/Icon";
import { Logo } from "../components/Logo";
import { Button, KdfBar, Notice, PassInput, StrengthMeter } from "../components/ui";
import { PhraseQuiz, RecoveryWordsCard } from "../components/RecoveryPhrase";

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

  if (!state) return <div className="page-wrap center"><Logo size={64} /></div>;
  const progress = step === "create" ? 1 : step === "backup" ? 2 : step === "done" ? 3 : 0;

  return (
    <div className="page-wrap">
      <div className="backdrop" aria-hidden="true"><span className="lattice" /></div>
      <header className="page-top">
        <div className="brand"><Logo size={34} /><span>PQ Wallet</span><span className="micro">Post-Quantum</span></div>
        <span className="net-pill"><i className="dot" />QMS Testnet 2</span>
      </header>
      <main className="page-main">
        {progress > 0 && <Stepper current={progress} />}
        <div className="panel" key={step}>
          {step === "welcome" && <Welcome onCreate={() => setStep("create")} onRestore={() => setStep("restore")} />}
          {step === "create" && <Create onBack={() => setStep("welcome")} onCreated={(s) => { setState(s); setStep("backup"); }} />}
          {step === "backup" && <BackupStep state={state} onState={setState} onDone={(s) => { setState(s); setStep("done"); }} />}
          {step === "done" && <Done minutes={state.autoLockMinutes} />}
          {step === "restore" && <Restore state={state} onBack={() => setStep(state.hasVault ? "done" : "welcome")} onRestored={(s) => { setState(s); setStep("done"); }} onState={setState} />}
        </div>
      </main>
      <footer className="page-foot">Testnet software. Signatures are verified on-chain by your own smart account.</footer>
    </div>
  );
}

function Stepper({ current }: { current: number }) {
  const steps = ["Password", "Recovery phrase", "Ready"];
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
      <div className="hero-logo"><Logo size={92} /></div>
      <h1 className="display">A wallet built for<br /><span className="grad-text">the quantum era</span></h1>
      <p className="lead wide">Every transaction is signed with LMS, a hash-based post-quantum signature, and checked on-chain by your own smart account on QMS. No ECDSA key exists that a quantum computer could break.</p>
      <div className="features">
        <Feature icon="atom" title="Post-quantum signatures">1,024 one-time LMS keys per account, tracked so none is ever used twice.</Feature>
        <Feature icon="lock" title="Encrypted on this device">Keys stay encrypted on this device and are only decrypted while unlocked. It auto-locks when idle.</Feature>
        <Feature icon="shield" title="You approve every site">Websites and WalletConnect apps connect only after you approve them, and each transaction needs your approval. Message signing stays off.</Feature>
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

function Create({ onBack, onCreated }: { onBack: () => void; onCreated: (s: StateView) => void }) {
  const [pass, setPass] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const strong = isAcceptablePassword(pass);
  const match = pass.length > 0 && pass === confirm;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!strong || !match || busy) return;
    setBusy(true);
    setError(null);
    try {
      const s = await api({ type: "createVault", password: pass });
      setPass(""); setConfirm("");
      onCreated(s);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <form className="stack" onSubmit={submit} data-testid="create">
      <h2 className="h2">Create a password</h2>
      <p className="lead">You'll use it to unlock PQ Wallet on this device. Next you'll get a 12-word recovery phrase for your backup.</p>
      <PassInput label="New password" value={pass} onChange={setPass} autoFocus testId="create-pass" placeholder={"At least " + MIN_PASSWORD_LENGTH + " characters"} />
      <StrengthMeter value={pass} password />
      <PassInput label="Confirm password" value={confirm} onChange={setConfirm} testId="create-confirm" />
      <KdfBar active={busy} />
      <Checklist items={[[pass.length >= MIN_PASSWORD_LENGTH, "At least " + MIN_PASSWORD_LENGTH + " characters"], [strong, "Rated Strong or better"], [match, "Both entries match"]]} />
      {error && <p className="err" role="alert">{error}</p>}
      <div className="btn-row">
        <Button variant="ghost" icon="back" onClick={onBack}>Back</Button>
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
    if (!pass || busy) return;
    setBusy(true);
    setError(null);
    try { const s = await api({ type: "unlock", password: pass }); setPass(""); setBusy(false); onState(s); } catch (err) { setError(errorText(err)); setBusy(false); }
  };
  return (
    <form className="stack" onSubmit={submit}>
      <Notice tone="info" title="Unlock to continue">Enter your wallet password.</Notice>
      <PassInput label="Password" value={pass} onChange={setPass} autoFocus testId="inline-unlock-pass" />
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

/** Shows an existing recovery phrase again after the wallet password is checked. */
function RevealPhrase({ onWords }: { onWords: (w: string[]) => void }) {
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pass || busy) return;
    setBusy(true); setError(null);
    try { const r = await api({ type: "revealRecoveryPhrase", password: pass }); setPass(""); setBusy(false); onWords(r.words); } catch (err) { setError(errorText(err)); setBusy(false); }
  };
  return (
    <form className="stack-sm" onSubmit={submit} data-testid="reveal-phrase">
      <PassInput label="Password" value={pass} onChange={setPass} testId="reveal-pass" />
      <KdfBar active={busy} />
      {error && <p className="err" role="alert">{error}</p>}
      <Button type="submit" variant="soft" icon="eye" busy={busy} disabled={!pass} data-testid="reveal-submit">Show recovery phrase</Button>
    </form>
  );
}

type BackupPhase = "intro" | "show" | "quiz" | "save";

function BackupStep({ state, onState, onDone }: { state: StateView; onState: (s: StateView) => void; onDone: (s: StateView) => void }) {
  const [phase, setPhase] = useState<BackupPhase>(state.hasRecoveryPhrase ? "save" : "intro");
  const [words, setWords] = useState<string[] | null>(null);
  const [wrote, setWrote] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (state.locked) return <div className="stack"><h2 className="h2">Back up your wallet</h2><InlineUnlock onState={onState} /></div>;

  const makePhrase = async () => {
    setBusy(true); setError(null);
    try {
      const r = await api({ type: "newRecoveryPhrase" });
      setWords(r.words); setWrote(false); setPhase("show"); setBusy(false);
      onState(await api({ type: "getState" }));
    } catch (err) { setError(errorText(err)); setBusy(false); }
  };
  const exportNow = async () => {
    setBusy(true); setError(null);
    try {
      const b = await api({ type: "exportBackup" });
      download(b.blob, b.filename);
      setSaved(b.filename);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const finish = async () => {
    setBusy(true); setError(null);
    try { onDone(await api({ type: "confirmBackup" })); } catch (err) { setError(errorText(err)); setBusy(false); }
  };

  return (
    <div className="stack" data-testid="backup">
      <div className="backup-hero">
        <span className="shield-big"><Icon name="shield" size={34} /></span>
        <div>
          <h2 className="h2">{phase === "save" ? "Download your encrypted backup" : "Your 12-word recovery phrase"}</h2>
          <p className="lead">This step is required before you can send.</p>
        </div>
      </div>
      {phase === "intro" && (
        <>
          <Notice tone="warn" title="Write it down on paper">
            Your recovery phrase is 12 words. Together with your encrypted backup file it restores this wallet on any device. Anyone who has both can take your funds, and nobody can recover them for you.
          </Notice>
          {error && <p className="err" role="alert">{error}</p>}
          <Button icon="key" busy={busy} onClick={() => void makePhrase()} data-testid="phrase-create">Show my recovery phrase</Button>
        </>
      )}
      {phase === "show" && words && (
        <>
          <RecoveryWordsCard words={words} />
          <Notice tone="danger" title="Never share these words">PQ Wallet will never ask for them. Don't type them into any website, chat or screenshot.</Notice>
          <label className="check big"><input type="checkbox" checked={wrote} onChange={(e) => setWrote(e.target.checked)} data-testid="phrase-wrote" /><span>I wrote down all 12 words in order and keep them offline.</span></label>
          <Button icon="check" disabled={!wrote} onClick={() => setPhase("quiz")} data-testid="phrase-continue">Continue</Button>
        </>
      )}
      {phase === "quiz" && words && <PhraseQuiz words={words} onBack={() => setPhase("show")} onPassed={() => { setWords(null); setPhase("save"); }} />}
      {phase === "save" && (!saved ? (
        <>
          <Notice tone="info" title="Encrypted with your recovery phrase">
            The backup file holds your one-time key records and is encrypted with your 12 words. To restore, you need the file and the phrase.
          </Notice>
          {error && <p className="err" role="alert">{error}</p>}
          <KdfBar active={busy} />
          <Button icon="download" busy={busy} onClick={() => void exportNow()} data-testid="backup-download">Download encrypted backup</Button>
          {!revealing ? (
            <button type="button" className="link" onClick={() => setRevealing(true)} data-testid="phrase-show-again">Need to see your recovery phrase again?</button>
          ) : <RevealPhrase onWords={(w) => { setWords(w); setRevealing(false); setWrote(false); setPhase("show"); }} />}
        </>
      ) : (
        <>
          <Notice tone="ok" title="Backup downloaded"><span className="mono">{saved}</span></Notice>
          <label className="check big"><input type="checkbox" checked={offline} onChange={(e) => setOffline(e.target.checked)} data-testid="ack-offline" /><span>I moved a copy somewhere off this computer (USB drive, another device or encrypted cloud storage).</span></label>
          <label className="check big"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} data-testid="ack-remember" /><span>I keep my 12-word recovery phrase safe. Without it the file can't be opened.</span></label>
          {error && <p className="err" role="alert">{error}</p>}
          <div className="btn-row">
            <Button variant="ghost" icon="download" onClick={() => setSaved(null)}>Make another</Button>
            <Button icon="shieldCheck" busy={busy} disabled={!offline || !remember} onClick={() => void finish()} data-testid="backup-finish">Finish backup</Button>
          </div>
        </>
      ))}
    </div>
  );
}

function Done({ minutes }: { minutes: number }) {
  return (
    <div className="stack done-step" data-testid="done">
      <div className="success-badge xl"><Icon name="check" size={44} /></div>
      <h2 className="h2 center-text">Your quantum-safe wallet is ready</h2>
      <p className="lead center-text">Open it from the PQ Wallet icon in your browser toolbar. Pin it from the extensions menu so it's one click away.</p>
      <div className="tips">
        <div><Icon name="lock" size={16} />Auto-locks after {minutes} {minutes === 1 ? "minute" : "minutes"} idle. Change it in Settings.</div>
        <div><Icon name="key" size={16} />Each send uses one of 1,024 one-time keys. The wallet warns you well before they run out.</div>
        <div><Icon name="shield" size={16} />Make a fresh backup after you add accounts or rotate a key.</div>
      </div>
      <Button variant="soft" onClick={() => window.close()}>Close this tab</Button>
    </div>
  );
}

function Restore({ state, onBack, onRestored, onState }: { state: StateView; onBack: () => void; onRestored: (s: StateView) => void; onState: (s: StateView) => void }) {
  const [blob, setBlob] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [phrase, setPhrase] = useState("");
  const [pass, setPass] = useState("");
  const [confirm, setConfirm] = useState("");
  const [replaceOk, setReplaceOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const merging = state.hasVault;
  const words = phrase.trim().split(/\s+/).filter(Boolean).length;
  const strong = isAcceptablePassword(pass);
  const match = pass.length > 0 && pass === confirm;
  const passOk = merging || (strong && match);
  const blocked = merging && (state.locked || !state.backupDone || state.backupStale);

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
    if (!blob || !phrase.trim() || !replaceOk || !passOk || blocked || busy) return;
    setBusy(true);
    setError(null);
    try {
      const s = await api({ type: "importBackup", blob, phrase, ...(merging ? {} : { password: pass }), merge: merging });
      setPhrase(""); setPass(""); setConfirm("");
      onRestored(s);
    } catch (err) {
      let text = errorText(err);
      try {
        const s = await api({ type: "getState" });
        onState(s);
        if (s.locked) text += " The wallet is locked. Unlock it and try again.";
        else text += " Check the account list: the backup may already have been added.";
      } catch { /* background still unreachable: keep the original error */ }
      setError(text);
      setBusy(false);
    }
  };

  return (
    <form className="stack" onSubmit={submit} data-testid="restore">
      <h2 className="h2">Restore from backup</h2>
      <p className="lead">{merging ? "Choose a backup file and enter its 12-word recovery phrase. Its accounts are added to this wallet; nothing here is removed, and your password stays the same." : "Choose your encrypted backup file, enter its 12-word recovery phrase, and set a password to unlock this device."}</p>
      {blocked && (
        <Notice tone="danger" title="Back up this wallet first">Unlock this wallet and download a current backup before adding another one.</Notice>
      )}
      <Notice tone="warn" title="One device at a time" icon="alert">
        This wallet's one-time keys should only be active on one device at a time. After restoring, stop signing on any other device that has this backup. Two devices signing with the same one-time keys can reuse a key. The wallet starts this copy on fresh random keys to make that unlikely, but it can't rule it out.
        <label className="check"><input type="checkbox" checked={replaceOk} onChange={(e) => setReplaceOk(e.target.checked)} data-testid="restore-ack" /><span>I'll use only this device</span></label>
      </Notice>
      <div className={"drop" + (drag ? " drag" : "") + (blob ? " has" : "")} onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={onDrop} onClick={() => input.current?.click()} role="button" tabIndex={0}>
        <Icon name={blob ? "file" : "upload"} size={26} />
        <strong>{blob ? name : "Drop your backup file here"}</strong>
        <span className="muted">{blob ? "Click to choose a different file" : "or click to browse (.json)"}</span>
        <input ref={input} type="file" accept="application/json,.json" hidden onChange={(e) => void readFile(e.target.files?.[0])} data-testid="restore-file" />
      </div>
      <PassInput label="12-word recovery phrase" value={phrase} onChange={(v) => { setPhrase(v); setError(null); }} testId="restore-pass" placeholder="word1 word2 word3 …" />
      <span className="micro" data-testid="restore-words">{words === 0 ? "Separate the words with spaces. A backup from an older PQ Wallet opens with its backup passphrase instead." : words + " of 12 words"}</span>
      {!merging && (
        <>
          <PassInput label="New password for this device" value={pass} onChange={setPass} testId="restore-new-pass" placeholder={"At least " + MIN_PASSWORD_LENGTH + " characters"} />
          <StrengthMeter value={pass} password />
          <PassInput label="Confirm password" value={confirm} onChange={setConfirm} testId="restore-new-confirm" />
        </>
      )}
      <KdfBar active={busy} />
      {error && <p className="err" role="alert" data-testid="restore-error">{error}</p>}
      <div className="btn-row">
        <Button variant="ghost" icon="back" onClick={onBack}>Back</Button>
        <Button type="submit" icon="upload" busy={busy} disabled={!blob || !phrase.trim() || !replaceOk || !passOk || blocked} data-testid="restore-submit">{merging ? "Add backup" : "Restore wallet"}</Button>
      </div>
    </form>
  );
}
