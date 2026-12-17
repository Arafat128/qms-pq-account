import { useCallback, useEffect, useState } from "react";
import type { ConnectionsView } from "../../../shared/messages";
import { api, errorText } from "../../api";
import { Button, toast } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { ScreenHead } from "./Send";

const day = (t: number) => new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

export function ConnectedSites({ nav }: { nav: Nav }) {
  const [v, setV] = useState<ConnectionsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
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
      {error && <p className="err" role="alert" data-testid="sites-error">{error}</p>}
    </div>
  );
}
