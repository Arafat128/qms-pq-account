import { useCallback, useEffect, useState } from "react";
import type { ConnectionsView } from "../../../shared/messages";
import { parseWcUri } from "../../../shared/wcPolicy";
import { api, errorText } from "../../api";
import { Button, toast } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { ScreenHead } from "./Send";

const day = (t: number) => new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

export function ConnectedSites({ nav }: { nav: Nav }) {
  const [v, setV] = useState<ConnectionsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [uri, setUri] = useState("");
  const uriCheck = uri.trim() ? parseWcUri(uri) : null;
  const load = useCallback(() => api({ type: "listConnections" }).then(setV, (e) => setError(errorText(e))), []);
  useEffect(() => { void load(); }, [load]);

  const run = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key); setError(null);
    try { await fn(); toast(done); await load(); } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };

  return (
    <div className="screen stack" data-testid="sites-screen">
      <ScreenHead title="Connected sites" onBack={() => nav({ name: "settings" })} />
      <section className="card tight stack-sm" data-testid="sites-list">
        <span className="eyebrow">Websites</span>
        {v && v.sites.length === 0 && <p className="micro" data-testid="sites-empty">No websites are connected.</p>}
        {v?.sites.map((s) => (
          <div className="site-row" key={s.origin} data-testid="site-row">
            <span className="site-meta">
              <strong className="mono">{s.origin}</strong>
              <span className="micro">Connected {day(s.connectedAt)} · expires {day(s.expiresAt)}</span>
            </span>
            <Button variant="soft" busy={busy === s.origin} onClick={() => void run(s.origin, () => api({ type: "disconnectSite", origin: s.origin }), "Disconnected")} data-testid="site-disconnect">Disconnect</Button>
          </div>
        ))}
        {v && v.sites.length > 1 && (
          <Button variant="danger" busy={busy === "*"} onClick={() => void run("*", () => api({ type: "disconnectAllSites" }), "All sites disconnected")} data-testid="sites-disconnect-all">Disconnect all</Button>
        )}
        <p className="micro">Connected sites can see your active address and ask you to approve transactions. Message signing is always off.</p>
      </section>
      <section className="card tight stack-sm" data-testid="wc-section">
        <span className="eyebrow">WalletConnect</span>
        <label className="field">
          <span className="field-label">Connect an app: paste its WalletConnect link</span>
          <input className="mono sm" value={uri} onChange={(e) => setUri(e.target.value)} placeholder="wc:…" spellCheck={false} autoComplete="off" data-testid="wc-uri" />
          {uriCheck && !uriCheck.ok && <span className="field-err" data-testid="wc-uri-error">{uriCheck.error}</span>}
        </label>
        <Button variant="soft" icon="plus" busy={busy === "pair"} disabled={!uriCheck?.ok} onClick={() => void run("pair", async () => { await api({ type: "wcPair", uri: uri.trim() }); setUri(""); }, "Waiting for the app. Approve it in the window that opens.")} data-testid="wc-pair">Connect app</Button>
        {v && v.walletConnect.length === 0 && <p className="micro" data-testid="wc-empty">No WalletConnect sessions.</p>}
        {v?.walletConnect.map((w) => (
          <div className="site-row" key={w.topic} data-testid="wc-session">
            <span className="site-meta">
              <strong>{w.name}</strong>
              <span className="mono micro">{w.origin ?? "unknown domain"}</span>
              <span className="micro">Expires {day(w.expiresAt)}</span>
            </span>
            <Button variant="soft" busy={busy === w.topic} onClick={() => void run(w.topic, () => api({ type: "wcDisconnect", topic: w.topic }), "Disconnected")} data-testid="wc-disconnect">Disconnect</Button>
          </div>
        ))}
        <p className="micro">Apps get QMS Testnet 2 and transaction requests only. You approve every transaction here.</p>
      </section>
      {error && <p className="err" role="alert" data-testid="sites-error">{error}</p>}
    </div>
  );
}
