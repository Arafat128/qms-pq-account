import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { scorePassphrase } from "../../shared/passphrase";
import { chunkAddress } from "../../shared/validate";
import { copyWithAutoClear } from "../clipboard";
import { Icon, type IconName } from "./Icon";

export function Button({ children, variant = "primary", icon, busy, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost" | "danger" | "soft"; icon?: IconName; busy?: boolean }) {
  return (
    <button {...rest} className={`btn btn-${variant} ${rest.className ?? ""}`} disabled={rest.disabled || busy} aria-busy={busy || undefined}>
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
        <button type="button" className="input-icon" onClick={() => setShow((s) => !s)} aria-label={show ? "Hide passphrase" : "Show passphrase"} tabIndex={-1}>
          <Icon name={show ? "eyeOff" : "eye"} size={17} />
        </button>
      </span>
    </label>
  );
}

export function StrengthMeter({ value }: { value: string }) {
  const s = scorePassphrase(value);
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
