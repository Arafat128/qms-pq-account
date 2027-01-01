import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { AccountSummary } from "../../../shared/messages";
import { parseAmount, shortAddress } from "../../../shared/validate";
import { DEFAULT_DAILY_LIMIT_QMS } from "../../../shared/constants";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Button } from "../../components/ui";

export function Accounts({ onChange, onMigrate }: { onChange: () => void; onMigrate?: () => void }) {
  const [list, setList] = useState<AccountSummary[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [label, setLabel] = useState("");
  const [limit, setLimit] = useState(DEFAULT_DAILY_LIMIT_QMS);
  const limitOk = (() => { const w = parseAmount(limit.trim()); return w !== null && w > 0n; })();
  const [adding, setAdding] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setList(await api({ type: "listAccounts" }));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try { await fn(); await load(); onChange(); } catch (e) { setError(errorText(e)); }
  };
  const add = (e: FormEvent) => { e.preventDefault(); if (label.trim()) void run(async () => { await api({ type: "createAccount", label: label.trim(), dailyLimit: limit.trim() }); setLabel(""); setLimit(DEFAULT_DAILY_LIMIT_QMS); setAdding(false); }); };
  const rename = (e: FormEvent, id: string) => { e.preventDefault(); if (draft.trim()) void run(async () => { await api({ type: "renameAccount", id, label: draft.trim() }); setEditing(null); }); };

  return (
    <div className="screen stack">
      <div className="screen-head"><h2>Accounts</h2></div>
      {loading && list.length === 0 && <p className="micro" data-testid="accounts-loading">Loading accounts…</p>}
      {!loading && list.length === 0 && error && (
        <div className="inline-retry" data-testid="accounts-retry-box">
          <span className="micro">{error}</span>
          <button type="button" className="link accent-link" onClick={() => void load()} data-testid="accounts-retry">Retry</button>
        </div>
      )}
      <ul className="accounts" data-testid="accounts">
        {list.map((a, i) => (
          <li key={a.id} className={a.active ? "active" : ""}>
            {editing === a.id ? (
              <form className="rename" onSubmit={(e) => rename(e, a.id)}>
                <input value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={32} autoFocus data-testid="rename-input" />
                <button className="icon-btn" type="submit" aria-label="Save name"><Icon name="check" /></button>
                <button className="icon-btn" type="button" onClick={() => setEditing(null)} aria-label="Cancel"><Icon name="x" /></button>
              </form>
            ) : (
              <>
                <button type="button" className="acct-row" onClick={() => void run(() => api({ type: "switchAccount", id: a.id }))} data-testid={`switch-${i}`}>
                  <span className="avatar" style={{ filter: `hue-rotate(${(i * 67) % 360}deg)` }} />
                  <span className="acct-main"><strong>{a.label}</strong><span className="mono muted">{shortAddress(a.address)}</span></span>
                  {a.active && <span className="active-mark"><Icon name="check" size={15} /></span>}
                </button>
                <button type="button" className="icon-btn" onClick={() => { setEditing(a.id); setDraft(a.label); }} aria-label={`Rename ${a.label}`} data-testid={`rename-${i}`}><Icon name="edit" size={16} /></button>
              </>
            )}
          </li>
        ))}
      </ul>
      {adding ? (
        <form className="card tight stack" onSubmit={add}>
          <label className="field">
            <span className="field-label">Account name</span>
            <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={32} placeholder="e.g. Savings" autoFocus data-testid="new-account-label" />
          </label>
          <label className="field">
            <span className="field-label" data-testid="new-account-limit-label">Daily sending limit (QMS, native QMS only)</span>
            <input className="mono" value={limit} onChange={(e) => setLimit(e.target.value.replace(",", "."))} inputMode="decimal" data-testid="new-account-limit" />
            <span className="micro">Native QMS only: allowlisted targets and ERC-20 or NFT transfers are not capped. Built into the account's address. Raising it later takes the 48-hour security delay; lowering is instant.</span>
          </label>
          <div className="btn-row">
            <Button type="button" variant="ghost" onClick={() => setAdding(false)}>Cancel</Button>
            <Button type="submit" icon="plus" disabled={!label.trim() || !limitOk} data-testid="create-account">Create</Button>
          </div>
        </form>
      ) : (
        <Button variant="soft" icon="plus" onClick={() => setAdding(true)} data-testid="add-account">Add account</Button>
      )}
      {onMigrate && <Button variant="ghost" onClick={onMigrate} data-testid="open-migration">Move to v2.4</Button>}
      {error && <p className="err" role="alert">{error}</p>}
      <p className="micro">Each account is its own PQAccount smart account with its own LMS key. Your backup covers all of them.</p>
    </div>
  );
}
