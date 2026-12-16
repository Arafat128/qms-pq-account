import { useEffect, useState } from "react";
import { AUTO_LOCK_OPTIONS, CHAIN_ID, DEFAULT_BUNDLER_URL, DEFAULT_RPC_URL } from "../../../shared/constants";
import type { PendingSendsView, SettingsView } from "../../../shared/messages";
import { validateServiceUrl } from "../../../shared/validate";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Button, Row, toast } from "../../components/ui";
import type { Nav } from "../PopupApp";

export function Settings({ nav, onSaved, onLock }: { nav: Nav; onSaved: () => void; onLock: () => void }) {
  const [s, setS] = useState<SettingsView | null>(null);
  const [rpc, setRpc] = useState("");
  const [bundler, setBundler] = useState("");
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
      toast(r.released === 1 ? "Released 1 pending send" : "Released " + r.released + " pending sends");
      await loadPending();
    } catch (e) { setError(errorText(e)); } finally { setReleasing(null); }
  };
  useEffect(() => {
    api({ type: "getSettings" }).then((v) => { setS(v); setRpc(v.rpcUrl); setBundler(v.bundlerUrl); }, (e) => setError(errorText(e)));
  }, []);

  const setLock = async (m: number) => {
    setError(null);
    try { setS(await api({ type: "updateSettings", autoLockMinutes: m })); onSaved(); toast(`Auto-lock set to ${m} min`); } catch (e) { setError(errorText(e)); }
  };

  const saveUrls = () => {
    if (!s) return;
    setError(null);
    const changes: { rpcUrl?: string; bundlerUrl?: string } = {};
    const patterns: string[] = [];
    for (const [key, val, cur] of [["rpcUrl", rpc, s.rpcUrl], ["bundlerUrl", bundler, s.bundlerUrl]] as const) {
      if (val.trim() === cur) continue;
      const c = validateServiceUrl(val);
      if (!c.ok) { setError(c.error); return; }
      changes[key] = c.url;
      patterns.push(c.pattern);
    }
    if (!patterns.length) return;
    setBusy(true);
    // Must run inside the click gesture, before any await.
    chrome.permissions.request({ origins: patterns }).then(async (granted) => {
      if (!granted) throw new Error("Permission to reach that host was not granted");
      const v = await api({ type: "updateSettings", ...changes });
      setS(v); setRpc(v.rpcUrl); setBundler(v.bundlerUrl);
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
            <button key={m} role="radio" aria-checked={s?.autoLockMinutes === m} className={s?.autoLockMinutes === m ? "on" : ""} onClick={() => void setLock(m)} data-testid={`autolock-${m}`}>
              {m < 60 ? `${m}m` : "1h"}
            </button>
          ))}
        </div>
      </section>
      <section className="card tight stack-sm">
        <span className="eyebrow">Network</span>
        <Row k="Chain" v={`QMS Testnet 2 · ${CHAIN_ID}`} />
        <label className="field"><span className="field-label">Bundler URL</span><input className="mono sm" value={bundler} onChange={(e) => setBundler(e.target.value)} spellCheck={false} placeholder={DEFAULT_BUNDLER_URL} data-testid="bundler-url" /></label>
        <label className="field"><span className="field-label">RPC URL</span><input className="mono sm" value={rpc} onChange={(e) => setRpc(e.target.value)} spellCheck={false} placeholder={DEFAULT_RPC_URL} data-testid="rpc-url" /></label>
        <Button variant="soft" busy={busy} onClick={saveUrls} disabled={!s || (rpc.trim() === s.rpcUrl && bundler.trim() === s.bundlerUrl)}>Save network</Button>
      </section>
      {pending && pending.items.length > 0 && (
        <section className="card tight stack-sm" data-testid="pending-sends">
          <span className="eyebrow">Pending sends</span>
          <p className="micro">{pending.items.length === 1 ? "1 earlier send has" : pending.items.length + " earlier sends have"} no confirmation yet. Their maximum cost stays reserved from your balance until they land or can no longer land.</p>
          {releasing === "confirm" ? (
            <>
              <p className="micro">Only release them if you're sure they can't be included any more (for example, you checked them on the explorer). If one still lands, a later send can fail on chain and use up a one-time signature.</p>
              <div className="row gap">
                <Button variant="soft" onClick={() => setReleasing(null)}>Keep them</Button>
                <Button variant="danger" onClick={() => void release()} data-testid="release-pending-confirm">Release</Button>
              </div>
            </>
          ) : (
            <Button variant="soft" busy={releasing === "busy"} onClick={() => setReleasing("confirm")} data-testid="release-pending">Release stuck pending sends</Button>
          )}
        </section>
      )}
      {error && <p className="err" role="alert" data-testid="settings-error">{error}</p>}
      <section className="card tight stack-sm">
        <span className="eyebrow">Security</span>
        <div className="sec-line"><Icon name="globeOff" size={16} />No website can connect to this wallet. dApp access is off by design in this version.</div>
        <div className="sec-line"><Icon name="atom" size={16} />Transactions are signed with LMS, a hash-based post-quantum signature.</div>
        <button className="link" onClick={() => nav({ name: "backup" })}>Backup & recovery →</button>
      </section>
      <Button variant="danger" icon="lock" onClick={onLock} data-testid="lock-now">Lock now</Button>
      <p className="micro center-text">QMS Quantum Wallet · v0.1.0 · Testnet</p>
    </div>
  );
}
