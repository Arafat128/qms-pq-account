import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { ConnectionsView } from "../../../shared/messages";
import { extractWcUri, parseWcUri } from "../../../shared/wcPolicy";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Button, toast } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { ScreenHead } from "./Send";

const day = (t: number) => new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** mode "walletconnect": the Connect screen from Home (paste a wc: link first); "all": Settings → Connected sites. */
export function ConnectedSites({ nav, mode = "all" }: { nav: Nav; mode?: "all" | "walletconnect" }) {
  const [v, setV] = useState<ConnectionsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [uri, setUri] = useState("");
  const link = extractWcUri(uri);
  const uriCheck = uri.trim() ? parseWcUri(link) : null;
  const load = useCallback(() => api({ type: "listConnections" }).then(setV, (e) => setError(errorText(e))), []);
  useEffect(() => { void load(); }, [load]);

  const run = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key); setError(null);
    try { await fn(); toast(done); await load(); } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };
  const pair = (e?: FormEvent) => {
    e?.preventDefault();
    if (!uriCheck?.ok || busy) return;
    void run("pair", async () => { await api({ type: "wcPair", uri: link }); setUri(""); }, "Waiting for the app. Approve it in the window that opens.");
  };
  const wcOnly = mode === "walletconnect";

  const wc = (
    <section className="card tight stack-sm" data-testid="wc-section">
      <span className="eyebrow"><Icon name="link" size={13} /> WalletConnect</span>
      <form className="stack-sm" onSubmit={pair}>
        <label className="field">
          <span className="field-label">Paste the app's WalletConnect link</span>
          <textarea className="mono sm wc-input" rows={wcOnly ? 3 : 2} value={uri} onChange={(e) => setUri(e.target.value)} placeholder="wc:…@2?relay-protocol=irn&symKey=…" spellCheck={false} autoComplete="off" autoFocus={wcOnly} data-testid="wc-uri" />
          {uriCheck && !uriCheck.ok && <span className="field-err" data-testid="wc-uri-error">{uriCheck.error}</span>}
          {uriCheck?.ok && <span className="field-ok" data-testid="wc-uri-ok"><Icon name="check" size={13} />Valid WalletConnect link</span>}
        </label>
        <Button type="submit" variant={wcOnly ? "primary" : "soft"} icon="link" busy={busy === "pair"} disabled={!uriCheck?.ok} data-testid="wc-pair">Connect</Button>
      </form>
      {wcOnly && (
        <ol className="micro wc-steps">
          <li>On the app (for example a QMS DEX), choose Connect wallet → WalletConnect.</li>
          <li>Click the copy icon next to the QR code to copy its link.</li>
          <li>Paste it here and press Connect, then review and approve the app.</li>
        </ol>
      )}
      <span className="eyebrow">Active sessions</span>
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
      <p className="micro">Apps get QMS Testnet 2 (chain 19480) and transaction requests only. You approve every transaction here; message signing stays off to protect your one-time keys.</p>
    </section>
  );

  return (
    <div className="screen stack" data-testid={wcOnly ? "connect-screen" : "sites-screen"}>
      <ScreenHead title={wcOnly ? "Connect an app" : "Connected sites"} onBack={() => nav({ name: wcOnly ? "home" : "settings" })} />
      {wcOnly && wc}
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
        {v && v.sites.length > 0 && (
          <Button variant="danger" busy={busy === "*"} onClick={() => void run("*", () => api({ type: "disconnectAllSites" }), "All sites disconnected")} data-testid="sites-disconnect-all">Disconnect all</Button>
        )}
        <p className="micro">Websites with the PQ Wallet button connect directly. Connected sites can see your active address and ask you to approve transactions.</p>
      </section>
      {!wcOnly && wc}
      {error && <p className="err" role="alert" data-testid="sites-error">{error}</p>}
    </div>
  );
}
