import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { ConnectionsView } from "../../../shared/messages";
import { extractWcUri, parseWcUri } from "../../../shared/wcPolicy";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Button, toast } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { beginWcPairing, cancelWcPairing, failWcPairing, INITIAL_WC_FLOW, markWcWaiting, postConnectRoute, reconcileWcSessions, type WcFlowState } from "../wcNav";
import { ScreenHead } from "./Send";

const day = (t: number) => new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** mode "walletconnect": the Connect screen from Home (paste a wc: link first); "all": Settings → Connected sites. */
export function ConnectedSites({ nav, mode = "all" }: { nav: Nav; mode?: "all" | "walletconnect" }) {
  const [v, setV] = useState<ConnectionsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [uri, setUri] = useState("");
  const [wcFlow, setWcFlow] = useState<WcFlowState>(INITIAL_WC_FLOW);
  const wcFlowRef = useRef(wcFlow);
  wcFlowRef.current = wcFlow;

  const link = extractWcUri(uri);
  const uriCheck = uri.trim() ? parseWcUri(link) : null;

  const load = useCallback(async () => {
    try {
      const next = await api({ type: "listConnections" });
      setV(next);
      const { state: reconciled, newlyConnected } = reconcileWcSessions(wcFlowRef.current, next.walletConnect);
      if (newlyConnected) {
        setWcFlow(reconciled);
        toast(`Connected to ${newlyConnected.name}`);
        const dest = postConnectRoute(mode);
        if (dest) nav(dest);
      }
    } catch (e) {
      setError(errorText(e));
    }
  }, [mode, nav]);

  useEffect(() => { void load(); }, [load]);

  // Poll active sessions while pairing/waiting and on window focus so approving in the popup
  // immediately updates state and navigates away from the WalletConnect URL screen.
  useEffect(() => {
    const onFocus = () => { void load(); };
    window.addEventListener("focus", onFocus);
    const active = wcFlow.phase === "pairing" || wcFlow.phase === "waiting";
    const t = active ? setInterval(() => { void load(); }, 1200) : undefined;
    return () => {
      window.removeEventListener("focus", onFocus);
      if (t) clearInterval(t);
    };
  }, [wcFlow.phase, load]);

  const run = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key); setError(null);
    try { await fn(); toast(done); await load(); } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };

  const pair = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!uriCheck?.ok || busy) return;
    setBusy("pair");
    setError(null);
    // Snapshot the sessions that exist now; if the list never loaded (or failed), fetch it first so an
    // existing session is never mistaken for the newly approved one.
    let existing = v?.walletConnect;
    if (!existing) {
      try { existing = (await api({ type: "listConnections" })).walletConnect; } catch { existing = undefined; }
    }
    const started = existing ? beginWcPairing(existing) : { ...INITIAL_WC_FLOW };
    setWcFlow(started);
    try {
      await api({ type: "wcPair", uri: link });
      setUri("");
      setWcFlow((cur) => markWcWaiting(cur));
      toast("Waiting for approval in the popup window");
      await load();
    } catch (err) {
      const msg = errorText(err);
      setError(msg);
      setWcFlow(failWcPairing(msg));
    } finally {
      setBusy(null);
    }
  };

  const cancelWaiting = () => {
    setWcFlow(cancelWcPairing());
    setError(null);
  };

  const wcOnly = mode === "walletconnect";
  const waiting = wcFlow.phase === "pairing" || wcFlow.phase === "waiting";

  const wc = (
    <section className="card tight stack-sm" data-testid="wc-section">
      <span className="eyebrow"><Icon name="link" size={13} /> WalletConnect</span>
      {waiting ? (
        <div className="wc-waiting stack-sm" data-testid="wc-waiting">
          <div className="row">
            <span className="spinner" aria-hidden="true" />
            <strong>Waiting for app approval…</strong>
          </div>
          <p className="micro">Approve the connection in the popup window. You'll return automatically once connected.</p>
          <div className="btn-row">
            <Button variant="ghost" onClick={cancelWaiting} data-testid="wc-cancel-wait">Cancel</Button>
            <Button variant="soft" onClick={() => void load()}>Check status</Button>
          </div>
        </div>
      ) : (
        <form className="stack-sm" onSubmit={(e) => void pair(e)}>
          <label className="field">
            <span className="field-label">Paste the app's WalletConnect link</span>
            <textarea className="mono sm wc-input" rows={wcOnly ? 3 : 2} value={uri} onChange={(e) => setUri(e.target.value)} placeholder="wc:…@2?relay-protocol=irn&symKey=…" spellCheck={false} autoComplete="off" autoFocus={wcOnly} data-testid="wc-uri" />
            {uriCheck && !uriCheck.ok && <span className="field-err" data-testid="wc-uri-error">{uriCheck.error}</span>}
            {uriCheck?.ok && <span className="field-ok" data-testid="wc-uri-ok"><Icon name="check" size={13} />Valid WalletConnect link</span>}
          </label>
          <Button type="submit" variant={wcOnly ? "primary" : "soft"} icon="link" busy={busy === "pair"} disabled={!uriCheck?.ok} data-testid="wc-pair">Connect</Button>
        </form>
      )}
      {wcOnly && !waiting && (
        <ol className="micro wc-steps">
          <li>On the app (for example a QMS DEX), choose Connect wallet → WalletConnect.</li>
          <li>Copy the WalletConnect link next to the QR code.</li>
          <li>Paste it here and press Connect, then approve the app.</li>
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
    </section>
  );

  return (
    <div className="screen stack" data-testid={wcOnly ? "connect-screen" : "connected-sites"}>
      <ScreenHead title={wcOnly ? "Connect an app" : "Connected sites"} onBack={() => nav({ name: wcOnly ? "home" : "settings" })} />
      {error && <p className="err" role="alert" data-testid="sites-error">{error}</p>}
      {wcOnly && wc}
      {!wcOnly && (
        <section className="card tight stack-sm">
          <span className="eyebrow">Browser sites</span>
          {v && v.sites.length === 0 && <p className="micro" data-testid="sites-empty">No browser sites connected.</p>}
          {v?.sites.map((s) => (
            <div className="site-row" key={s.origin} data-testid="site-row">
              <span className="site-meta">
                <strong className="mono">{s.origin}</strong>
                <span className="micro">Expires {day(s.expiresAt)}</span>
              </span>
              <Button variant="soft" busy={busy === s.origin} onClick={() => void run(s.origin, () => api({ type: "disconnectSite", origin: s.origin }), "Disconnected")} data-testid="site-disconnect">Disconnect</Button>
            </div>
          ))}
          {v && v.sites.length > 1 && (
            <Button variant="danger" busy={busy === "all"} onClick={() => void run("all", () => api({ type: "disconnectAllSites" }), "All sites disconnected")} data-testid="sites-disconnect-all">Disconnect all</Button>
          )}
        </section>
      )}
      {!wcOnly && wc}
    </div>
  );
}
