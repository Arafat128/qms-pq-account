import { useEffect, useState } from "react";
import { AUTO_LOCK_OPTIONS, CHAIN_ID, DEFAULT_BUNDLER_URL, DEFAULT_RPC_URL } from "../../../shared/constants";
import { MAX_EXTRA_URLS, type PendingSendsView, type SettingsView } from "../../../shared/messages";
import { validateServiceUrl } from "../../../shared/validate";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Button, Row, toast } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { BACKUP_RPC_NUDGE, NETWORK_EXTRAS_HINT, pendingCheckText, pendingSendsSummary, RELEASE_WARNING, releasedToast, WATCH_RESTART_HINT } from "../../copy";

export function Settings({ nav, onSaved, onLock }: { nav: Nav; onSaved: () => void; onLock: () => void }) {
  const [s, setS] = useState<SettingsView | null>(null);
  const [rpc, setRpc] = useState("");
  const [bundler, setBundler] = useState("");
  const [rpcBackups, setRpcBackups] = useState("");
  const [bundlerExtras, setBundlerExtras] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingSendsView | null>(null);
  const [releasing, setReleasing] = useState<"confirm" | "busy" | null>(null);
  const loadPending = () => api({ type: "getPendingSends" }).then(setPending, () => setPending(null));
  useEffect(() => { void loadPending(); }, []);
  const release = async () => {
    setError(null);
    setReleasing("busy");
    try {
      const r = await api({ type: "releasePendingSends", confirm: true });
      toast(releasedToast(r.released));
      await loadPending();
    } catch (e) { setError(errorText(e)); } finally { setReleasing(null); }
  };
  useEffect(() => {
    api({ type: "getSettings" }).then(showSettings, (e) => setError(errorText(e)));
  }, []);

  function showSettings(v: SettingsView) {
    setS(v); setRpc(v.rpcUrl); setBundler(v.bundlerUrl); setRpcBackups(v.rpcFallbackUrls.join("\n")); setBundlerExtras(v.bundlerUrls.join("\n"));
  }
  const lines = (t: string) => t.split(/\s+/).map((x) => x.trim()).filter(Boolean);
  const sameList = (t: string, cur: string[] | undefined) => lines(t).join("\n") === (cur ?? []).join("\n");
  const unchanged = !s || (rpc.trim() === s.rpcUrl && bundler.trim() === s.bundlerUrl && sameList(rpcBackups, s.rpcFallbackUrls) && sameList(bundlerExtras, s.bundlerUrls));

  const setLock = async (m: number) => {
    setError(null);
    try { setS(await api({ type: "updateSettings", autoLockMinutes: m })); onSaved(); toast(`Auto-lock set to ${m} min`); } catch (e) { setError(errorText(e)); }
  };

  const setWatch = async (on: boolean) => {
    setError(null);
    try { setS(await api({ type: "updateSettings", watchAfterRestart: on })); toast(on ? "Security watch kept after restart" : "Security watch stops at browser close"); } catch (e) { setError(errorText(e)); }
  };

  const saveUrls = () => {
    if (!s) return;
    setError(null);
    const changes: { rpcUrl?: string; bundlerUrl?: string; rpcFallbackUrls?: string[]; bundlerUrls?: string[] } = {};
    const patterns: string[] = [];
    for (const [key, text, cur] of [["rpcFallbackUrls", rpcBackups, s.rpcFallbackUrls], ["bundlerUrls", bundlerExtras, s.bundlerUrls]] as const) {
      if (sameList(text, cur)) continue;
      const list = lines(text);
      if (list.length > MAX_EXTRA_URLS) { setError(`Add at most ${MAX_EXTRA_URLS} ${key === "rpcFallbackUrls" ? "backup RPCs" : "extra bundlers"}`); return; }
      const out: string[] = [];
      for (const u of list) {
        const c = validateServiceUrl(u);
        if (!c.ok) { setError(c.error); return; }
        out.push(c.url);
        patterns.push(c.pattern);
      }
      changes[key] = out;
    }
    for (const [key, val, cur] of [["rpcUrl", rpc, s.rpcUrl], ["bundlerUrl", bundler, s.bundlerUrl]] as const) {
      if (val.trim() === cur) continue;
      const c = validateServiceUrl(val);
      if (!c.ok) { setError(c.error); return; }
      changes[key] = c.url;
      patterns.push(c.pattern);
    }
    if (!Object.keys(changes).length) return;
    setBusy(true);
    // Must run inside the click gesture, before any await.
    (patterns.length ? chrome.permissions.request({ origins: [...new Set(patterns)] }) : Promise.resolve(true)).then(async (granted) => {
      if (!granted) throw new Error("Permission to reach that host was not granted");
      const v = await api({ type: "updateSettings", ...changes });
      showSettings(v);
      toast("Network settings saved");
    }).catch((e) => setError(e instanceof Error && !("code" in e) ? e.message : errorText(e))).finally(() => setBusy(false));
  };

  return (
    <div className="screen stack">
      <div className="screen-head"><h2>Settings</h2></div>

      <section className="card tight stack-sm">
        <span className="eyebrow">Auto-lock after inactivity</span>
        <div className="seg" role="radiogroup" data-testid="autolock">
          {AUTO_LOCK_OPTIONS.map((m) => (
            <button type="button" key={m} role="radio" aria-checked={s?.autoLockMinutes === m} className={s?.autoLockMinutes === m ? "on" : ""} onClick={() => void setLock(m)} data-testid={`autolock-${m}`}>
              {m < 60 ? `${m}m` : "1h"}
            </button>
          ))}
        </div>
      </section>

      <section className="card tight stack-sm" data-testid="network-simple">
        <div className="row">
          <span className="eyebrow">Network</span>
          <span className="net-pill"><i className="dot" />QMS Testnet 2</span>
        </div>
        <p className="micro">Connected to QMS Testnet 2 with post-quantum smart-account protection.</p>
      </section>

      <section className="card tight stack-sm">
        <span className="eyebrow">Security</span>
        <label className="check" data-testid="watch-restart">
          <input type="checkbox" checked={s?.watchAfterRestart ?? true} disabled={!s} onChange={(e) => void setWatch(e.target.checked)} />
          <span>Keep watching after a browser restart<br /><span className="micro">{WATCH_RESTART_HINT}</span></span>
        </label>
        <div className="sec-line"><Icon name="shield" size={15} />Every connection and transaction requires your approval. Message signing is off.</div>
        <div className="settings-links">
          <button type="button" className="settings-nav-row" onClick={() => nav({ name: "sites" })} data-testid="open-sites">
            <span><Icon name="link" size={15} /> Connected sites</span>
            <Icon name="chevronRight" size={15} />
          </button>
          <button type="button" className="settings-nav-row" onClick={() => nav({ name: "backup" })}>
            <span><Icon name="shield" size={15} /> Backup & recovery</span>
            <Icon name="chevronRight" size={15} />
          </button>
          <button type="button" className="settings-nav-row" onClick={() => nav({ name: "rotation" })}>
            <span><Icon name="key" size={15} /> Key rotation</span>
            <Icon name="chevronRight" size={15} />
          </button>
          <button type="button" className="settings-nav-row" onClick={() => nav({ name: "tokenPolicy" })} data-testid="open-token-policy">
            <span><Icon name="sliders" size={15} /> Token limits & allowlist</span>
            <Icon name="chevronRight" size={15} />
          </button>
        </div>
      </section>

      {/* Dedicated Advanced Settings for developers & power users */}
      <section className="card tight stack-sm" data-testid="advanced-settings">
        <button
          type="button"
          className="adv-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((o) => !o)}
          data-testid="advanced-settings-toggle"
        >
          <span className="adv-toggle-left">
            <Icon name="sliders" size={15} />
            <span>Advanced Settings</span>
          </span>
          <Icon name={advancedOpen ? "chevronDown" : "chevronRight"} size={16} />
        </button>
        {advancedOpen && (
          <div className="stack-sm adv-body" data-testid="advanced-settings-body">
            <Row k="Chain ID" v={`QMS Testnet 2 · ${CHAIN_ID}`} mono />
            <label className="field"><span className="field-label">Bundler URL</span><input className="mono sm" value={bundler} onChange={(e) => setBundler(e.target.value)} spellCheck={false} placeholder={DEFAULT_BUNDLER_URL} data-testid="bundler-url" /></label>
            <label className="field"><span className="field-label">RPC URL</span><input className="mono sm" value={rpc} onChange={(e) => setRpc(e.target.value)} spellCheck={false} placeholder={DEFAULT_RPC_URL} data-testid="rpc-url" /></label>
            <label className="field"><span className="field-label">Backup RPC URLs (one per line, up to {MAX_EXTRA_URLS})</span><textarea className="mono sm" rows={2} value={rpcBackups} onChange={(e) => setRpcBackups(e.target.value)} spellCheck={false} placeholder="https://" data-testid="rpc-backups" /></label>
            {s && s.rpcFallbackUrls.length === 0 && <p className="micro warn-text" data-testid="rpc-backup-nudge">{BACKUP_RPC_NUDGE}</p>}
            <label className="field"><span className="field-label">Extra bundler URLs (one per line, up to {MAX_EXTRA_URLS})</span><textarea className="mono sm" rows={2} value={bundlerExtras} onChange={(e) => setBundlerExtras(e.target.value)} spellCheck={false} placeholder="https://" data-testid="bundler-extras" /></label>
            <p className="micro">{NETWORK_EXTRAS_HINT}</p>
            <Button variant="soft" busy={busy} onClick={saveUrls} disabled={unchanged} data-testid="save-network">Save network</Button>

            {pending && pending.items.length === 0 && pending.lastCheck && pending.lastCheck.cleared > 0 && (
              <div className="stack-sm" data-testid="pending-check">
                <div className="divider" />
                <span className="eyebrow">Pending sends</span>
                <p className="micro" data-testid="pending-last-check">{pendingCheckText(pending.lastCheck)}</p>
              </div>
            )}
            {pending && pending.items.length > 0 && (
              <div className="stack-sm" data-testid="pending-sends">
                <div className="divider" />
                <span className="eyebrow">Pending sends</span>
                <p className="micro">{pendingSendsSummary(pending.items.length)}</p>
                {pending.lastCheck && <p className="micro" data-testid="pending-last-check">{pendingCheckText(pending.lastCheck)}</p>}
                {releasing === "confirm" ? (
                  <>
                    <p className="micro" data-testid="release-warning">{RELEASE_WARNING}</p>
                    <div className="row gap">
                      <Button variant="soft" onClick={() => setReleasing(null)}>Keep them</Button>
                      <Button variant="danger" onClick={() => void release()} data-testid="release-pending-confirm">Release</Button>
                    </div>
                  </>
                ) : (
                  <Button variant="soft" busy={releasing === "busy"} onClick={() => setReleasing("confirm")} data-testid="release-pending">Release stuck pending sends</Button>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {error && <p className="err" role="alert" data-testid="settings-error">{error}</p>}
      <Button variant="danger" icon="lock" onClick={onLock} data-testid="lock-now">Lock now</Button>
      <p className="micro center-text">PQ Wallet · v1.2.1 · QMS Testnet 2</p>
    </div>
  );
}
