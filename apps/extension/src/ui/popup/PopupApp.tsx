import { useCallback, useEffect, useMemo, useState } from "react";
import type { AccountView, ReviewView, SecurityAlertView, SentView, StateView } from "../../shared/messages";
import { api } from "../api";
import { useActivityPing } from "../hooks";
import { Icon, type IconName } from "../components/Icon";
import { Logo } from "../components/Logo";
import { ToastHost } from "../components/ui";
import { Accounts } from "./screens/Accounts";
import { Activity } from "./screens/Activity";
import { Backup } from "./screens/Backup";
import { Home } from "./screens/Home";
import { NoVault } from "./screens/NoVault";
import { Receive } from "./screens/Receive";
import { Rotation } from "./screens/Rotation";
import { ForeignSigner } from "./screens/ForeignSigner";
import { Review, SendForm, Sent } from "./screens/Send";
import { Settings } from "./screens/Settings";
import { Unlock } from "./screens/Unlock";
import { ConnectedSites } from "./screens/ConnectedSites";
import { DappApproval } from "./screens/DappApproval";
import { SecurityAlerts } from "../components/SecurityAlerts";
import { collectNotifications, NotificationCenter } from "../components/NotificationCenter";

export type Route =
  | { name: "home" } | { name: "send"; to?: string; amount?: string } | { name: "review"; review: ReviewView; to: string; amount: string }
  | { name: "sent"; sent: SentView; review: ReviewView } | { name: "receive" } | { name: "activity" } | { name: "accounts" }
  | { name: "backup" } | { name: "settings" } | { name: "rotation" } | { name: "security"; accountId: string; cancel: boolean } | { name: "foreign" } | { name: "sites" } | { name: "connect" } | { name: "notifications" };
export type Nav = (r: Route) => void;

type TabDef = { name: "home" | "activity" | "accounts" | "settings"; icon: IconName; label: string };
const LEFT_TABS: TabDef[] = [
  { name: "home", icon: "home", label: "Home" },
  { name: "activity", icon: "activity", label: "Activity" },
];
const RIGHT_TABS: TabDef[] = [
  { name: "accounts", icon: "users", label: "Accounts" },
  { name: "settings", icon: "settings", label: "Settings" },
];
const ALL_TABS: TabDef[] = [...LEFT_TABS, ...RIGHT_TABS];

const NOTIF_READ_KEY = "pqNotifReadIds";

/** Set when the background opened this window to approve a site's request. */
const REQUEST_ID = (() => { const id = new URLSearchParams(location.search).get("request"); return id && /^[0-9a-f]{32}$/.test(id) ? id : null; })();

export function PopupApp() {
  const [state, setState] = useState<StateView | null>(null);
  const [route, setRoute] = useState<Route>({ name: "home" });
  const [view, setView] = useState<AccountView | null>(null);
  const [secAlerts, setSecAlerts] = useState<SecurityAlertView[]>([]);
  const [readIds, setReadIds] = useState<Set<string>>(() => new Set());

  const refresh = useCallback(async () => {
    try { setState(await api({ type: "getState" })); } catch { /* service worker restarting */ }
  }, []);
  useEffect(() => {
    void refresh();
    const t = setInterval(refresh, 1500);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    chrome.storage?.local?.get(NOTIF_READ_KEY).then((got) => {
      const arr = got?.[NOTIF_READ_KEY];
      if (Array.isArray(arr)) setReadIds(new Set(arr.filter((x): x is string => typeof x === "string")));
    }).catch(() => undefined);
  }, []);

  const persistRead = useCallback((next: Set<string>) => {
    setReadIds(next);
    chrome.storage?.local?.set({ [NOTIF_READ_KEY]: [...next].slice(-100) }).catch(() => undefined);
  }, []);

  // Opened from a security notification: go to that account's alert (after unlocking if needed).
  useEffect(() => {
    if (!state || !state.hasVault || state.locked) return;
    void chrome.storage.session.get("watchIntent").then(async (got) => {
      const intent = got.watchIntent as { accountId: string; action: "cancel" | "review" } | undefined;
      if (!intent) return;
      await chrome.storage.session.remove("watchIntent");
      await api({ type: "switchAccount", id: intent.accountId }).catch(() => undefined);
      setRoute({ name: "security", accountId: intent.accountId, cancel: intent.action === "cancel" });
      void refresh();
    });
  }, [state?.locked, state?.hasVault, refresh]);

  const unlocked = !!state && state.hasVault && !state.locked;
  useActivityPing(unlocked);

  const loadView = useCallback(async () => {
    try { setView(await api({ type: "getAccountView" })); } catch { /* locked */ }
  }, []);
  useEffect(() => {
    if (!unlocked) { setView(null); setSecAlerts([]); return; }
    void loadView();
    const loadAlerts = () => api({ type: "getSecurityAlerts" }).then((r) => setSecAlerts(r.alerts), () => undefined);
    void loadAlerts();
    const t = setInterval(loadView, 8000);
    const t2 = setInterval(loadAlerts, 10000);
    return () => { clearInterval(t); clearInterval(t2); };
  }, [unlocked, route.name, state?.activeAccountId, loadView]);

  const notifications = useMemo(() => collectNotifications(view, state, secAlerts), [view, state, secAlerts]);
  const unreadCount = useMemo(() => notifications.filter((n) => !readIds.has(n.id)).length, [notifications, readIds]);

  const markRead = useCallback((id: string) => {
    const next = new Set(readIds);
    next.add(id);
    persistRead(next);
  }, [readIds, persistRead]);

  const markAllRead = useCallback(() => {
    const next = new Set(readIds);
    for (const n of notifications) next.add(n.id);
    persistRead(next);
  }, [readIds, notifications, persistRead]);

  if (!state) return <div className="app center"><Logo size={56} spin /></div>;
  if (!state.hasVault) return <NoVault />;
  if (state.locked) return <Unlock state={state} onUnlocked={(s) => { setState(s); setRoute({ name: "home" }); }} />;

  if (REQUEST_ID) {
    return (
      <div className="app">
        <main className="content approval-content"><DappApproval requestId={REQUEST_ID} /></main>
        <ToastHost />
      </div>
    );
  }

  const nav: Nav = (r) => setRoute(r);
  const lock = async () => setState(await api({ type: "lock" }));
  const tab = ALL_TABS.some((t) => t.name === route.name) ? route.name : null;

  return (
    <div className="app">
      <header className="topbar">
        <button type="button" className="acct-pill" onClick={() => nav({ name: "accounts" })} data-testid="account-pill">
          <span className="acct-avatar"><Logo size={28} /></span>
          <span className="acct-name-row">
            <span className="acct-name">{view?.label ?? "…"}</span>
            <Icon name="chevronDown" size={14} className="acct-chev" />
          </span>
        </button>
        <div className="topbar-actions">
          <button
            type="button"
            className={"notif-circle" + (route.name === "notifications" ? " active" : "")}
            onClick={() => nav(route.name === "notifications" ? { name: "home" } : { name: "notifications" })}
            aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : "Notifications"}
            title="Notifications"
            data-testid="notif-bell"
          >
            <Icon name="bell" size={16} />
            {unreadCount > 0 && <span className="notif-badge" data-testid="notif-badge">{unreadCount > 9 ? "9+" : unreadCount}</span>}
          </button>
          <button type="button" className="lock-circle" onClick={lock} aria-label="Lock wallet" title="Lock" data-testid="lock">
            <Icon name="lock" size={15} />
          </button>
        </div>
      </header>
      <main className="content" key={route.name}>
        {route.name === "home" && <Home view={view} state={state} nav={nav} />}
        {route.name === "send" && <SendForm view={view} state={state} nav={nav} initialTo={route.to} initialAmount={route.amount} />}
        {route.name === "review" && <Review review={route.review} nav={nav} to={route.to} amount={route.amount} />}
        {route.name === "sent" && <Sent sent={route.sent} review={route.review} nav={nav} />}
        {route.name === "receive" && <Receive view={view} nav={nav} />}
        {route.name === "activity" && <Activity />}
        {route.name === "accounts" && <Accounts onChange={() => { void refresh(); void loadView(); }} />}
        {route.name === "backup" && <Backup state={state} nav={nav} />}
        {route.name === "settings" && <Settings nav={nav} onSaved={refresh} onLock={lock} />}
        {route.name === "rotation" && <Rotation nav={nav} state={state} onDone={loadView} />}
        {route.name === "foreign" && <ForeignSigner nav={nav} />}
        {route.name === "sites" && <ConnectedSites nav={nav} />}
        {route.name === "connect" && <ConnectedSites nav={nav} mode="walletconnect" />}
        {route.name === "notifications" && (
          <NotificationCenter items={notifications} readIds={readIds} onMarkAllRead={markAllRead} onMarkRead={markRead} nav={nav} />
        )}
        {route.name === "security" && (
          <div className="screen stack" data-testid="security-screen">
            <SecurityAlerts locked={false} includeInfo onCancelled={() => { void refresh(); void loadView(); }} />
            {route.cancel && <p className="micro">Review the alert above, then confirm "Cancel this rotation".</p>}
            <button type="button" className="link" onClick={() => nav({ name: "home" })}>Back to home</button>
          </div>
        )}
      </main>
      <div className="tabbar-dock">
        <nav className="tabbar" aria-label="Main navigation">
          {LEFT_TABS.map((t) => (
            <button type="button" key={t.name} className={tab === t.name ? "tab-btn on" : "tab-btn"} onClick={() => nav({ name: t.name })} data-testid={`tab-${t.name}`} aria-label={t.label} title={t.label}>
              <Icon name={t.icon} size={19} />
            </button>
          ))}
          <button
            type="button"
            className={"tab-fab" + (route.name === "connect" ? " on" : "")}
            onClick={() => nav({ name: "connect" })}
            aria-label="WalletConnect"
            title="WalletConnect"
            data-testid="tab-qr"
          >
            <Icon name="qr" size={20} />
          </button>
          {RIGHT_TABS.map((t) => (
            <button type="button" key={t.name} className={tab === t.name ? "tab-btn on" : "tab-btn"} onClick={() => nav({ name: t.name })} data-testid={`tab-${t.name}`} aria-label={t.label} title={t.label}>
              <Icon name={t.icon} size={19} />
            </button>
          ))}
        </nav>
      </div>
      <ToastHost />
    </div>
  );
}
