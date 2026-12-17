import { useEffect, useMemo, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { scorePassphrase, scorePassword } from "../../shared/passphrase";
import { chunkAddress } from "../../shared/validate";
import { KDF_PORT } from "../../shared/constants";
import { copyWithAutoClear } from "../clipboard";
import { Icon, type IconName } from "./Icon";

/** type defaults to "button": only an explicit type="submit" submits a form, so a Back or Cancel button never fires a
 *  submit after its screen has removed the form ("Form submission canceled because the form is not connected"). */
export function Button({ children, variant = "primary", icon, busy, type = "button", ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost" | "danger" | "soft"; icon?: IconName; busy?: boolean }) {
  return (
    <button {...rest} type={type} className={`btn btn-${variant} ${rest.className ?? ""}`} disabled={rest.disabled || busy} aria-busy={busy || undefined}>
      {busy ? <span className="spinner" /> : icon ? <Icon name={icon} size={17} /> : null}
      <span>{children}</span>
    </button>
  );
}

export function PassInput({ label, value, onChange, autoFocus, testId, placeholder }: { label: string; value: string; onChange: (v: string) => void; autoFocus?: boolean; testId?: string; placeholder?: string }) {
  const [show, setShow] = useState(false);
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <span className="input-wrap">
        <input type={show ? "text" : "password"} value={value} onChange={(e) => onChange(e.target.value)} autoFocus={autoFocus} autoComplete="off" spellCheck={false} data-testid={testId} placeholder={placeholder} />
        <button type="button" className="input-icon" onClick={() => setShow((s) => !s)} aria-label={show ? "Hide" : "Show"} tabIndex={-1}>
          <Icon name={show ? "eyeOff" : "eye"} size={17} />
        </button>
      </span>
    </label>
  );
}

export function StrengthMeter({ value, password }: { value: string; password?: boolean }) {
  const s = password ? scorePassword(value) : scorePassphrase(value);
  return (
    <div className="meter" data-score={value ? s.score : -1} data-testid="strength">
      <div className="meter-bars">{[0, 1, 2, 3].map((i) => <span key={i} className={value && s.score > i ? "on" : ""} />)}</div>
      <div className="meter-row">
        <span className="meter-label">{value ? s.label : "Strength"}</span>
        {value && <span className="meter-bits mono">≈{s.bits} bits</span>}
      </div>
      {value && s.hints.length > 0 && <ul className="meter-hints">{s.hints.slice(0, 2).map((h) => <li key={h}>{h}</li>)}</ul>}
    </div>
  );
}

export function Notice({ tone = "info", icon, title, children, action }: { tone?: "info" | "warn" | "danger" | "ok"; icon?: IconName; title?: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className={`notice notice-${tone}`} role={tone === "danger" ? "alert" : undefined}>
      <Icon name={icon ?? (tone === "ok" ? "shieldCheck" : tone === "info" ? "shield" : "alert")} size={18} />
      <div className="notice-body">
        {title && <strong>{title}</strong>}
        {children && <div>{children}</div>}
        {action}
      </div>
    </div>
  );
}

let toastSetter: ((t: string | null) => void) | null = null;
export function toast(text: string) { toastSetter?.(text); }
export function ToastHost() {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    toastSetter = setText;
    return () => { toastSetter = null; };
  }, []);
  useEffect(() => {
    if (!text) return;
    const t = setTimeout(() => setText(null), 2600);
    return () => clearTimeout(t);
  }, [text]);
  return text ? <div className="toast" role="status" data-testid="toast"><Icon name="check" size={16} />{text}</div> : null;
}

export function CopyButton({ value, label = "Copy", sensitive, compact }: { value: string; label?: string; sensitive?: boolean; compact?: boolean }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try {
      const secs = await copyWithAutoClear(value, { sensitive });
      setDone(true);
      toast(`Copied · clipboard clears in ${secs}s`);
      setTimeout(() => setDone(false), 1600);
    } catch {
      toast("Couldn't access the clipboard");
    }
  };
  return (
    <button type="button" className={`copy ${compact ? "compact" : ""} ${done ? "done" : ""}`} onClick={copy} aria-label={label} data-testid="copy">
      <Icon name={done ? "check" : "copy"} size={15} />
      {!compact && <span>{done ? "Copied" : label}</span>}
    </button>
  );
}

export function AddressBlock({ address }: { address: string }) {
  return (
    <div className="addr-block mono" aria-label={address}>
      {chunkAddress(address).map((c, i) => <span key={i} className={i === 0 ? "dim" : i % 2 ? "" : "alt"}>{c}</span>)}
    </div>
  );
}

export function LeafRing({ used, total, size = 88 }: { used: number; total: number; size?: number }) {
  const r = 38;
  const c = 2 * Math.PI * r;
  const frac = total > 0 ? Math.min(1, used / total) : 0;
  const tone = total - used <= Math.ceil(total * 0.1) ? "warn" : "ok";
  return (
    <svg className={`ring ring-${tone}`} width={size} height={size} viewBox="0 0 88 88" aria-label={`${used} of ${total} one-time keys used`}>
      <circle cx="44" cy="44" r={r} className="ring-track" />
      <circle cx="44" cy="44" r={r} className="ring-fill" strokeDasharray={c} strokeDashoffset={c * (1 - Math.max(frac, 0.004))} transform="rotate(-90 44 44)" />
      <text x="44" y="42" textAnchor="middle" className="ring-num">{used}</text>
      <text x="44" y="56" textAnchor="middle" className="ring-sub">/ {total}</text>
    </svg>
  );
}

export function Row({ k, v, mono }: { k: string; v: ReactNode; mono?: boolean }) {
  return (
    <div className="row">
      <span className="row-k">{k}</span>
      <span className={mono ? "row-v mono" : "row-v"}>{v}</span>
    </div>
  );
}

/** Live countdown to a chain timestamp; chainTime is the chain's clock when the data was read. */
export function Countdown({ until, chainTime }: { until: number; chainTime: number }) {
  const skew = useMemo(() => chainTime - Date.now() / 1000, [chainTime]);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const left = Math.max(0, Math.floor(until - (now / 1000 + skew)));
  const d = Math.floor(left / 86400), h = Math.floor((left % 86400) / 3600), m = Math.floor((left % 3600) / 60), s = left % 60;
  const text = left === 0 ? "now" : d > 0 ? `${d}d ${h}h ${m}m` : h > 0 ? `${h}h ${m}m ${s}s` : `${m}m ${s}s`;
  return <span className="mono" data-testid="countdown">{text}</span>;
}

/** Argon2id progress while the password or recovery phrase is being stretched; the background worker pushes it over a runtime port. */
export function KdfBar({ active }: { active: boolean }) {
  const [value, setValue] = useState<number | null>(null);
  useEffect(() => {
    if (!active) { setValue(null); return; }
    const port = chrome.runtime.connect({ name: KDF_PORT });
    port.onMessage.addListener((m: { kdf?: unknown }) => { if (typeof m?.kdf === "number") setValue(m.kdf >= 1 ? null : m.kdf); });
    return () => port.disconnect();
  }, [active]);
  if (value === null) return null;
  const p = Math.round(value * 100);
  return (
    <div className="stack-sm" data-testid="kdf-progress" role="progressbar" aria-valuenow={p} aria-valuemin={0} aria-valuemax={100}>
      <div className="bar"><div style={{ width: `${p}%` }} /></div>
      <span className="micro">Securing your wallet (Argon2id, 64 MiB)… {p}%</span>
    </div>
  );
}
