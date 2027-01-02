import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AccountView, ReviewView, SecurityAlertView, SentView, StateView, SwapReviewView, SwapSentView } from "../../shared/messages";
import type { SlippageBps } from "../../shared/swap";
import { api, errorText } from "../api";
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
import { SwapForm, SwapReview, SwapSent } from "./screens/Swap";
import { Settings } from "./screens/Settings";
import { TokenPolicy } from "./screens/TokenPolicy";
import { Migration } from "./screens/Migration";
import { Unlock } from "./screens/Unlock";
import { ConnectedSites } from "./screens/ConnectedSites";
import { DappApproval } from "./screens/DappApproval";
import { SecurityAlerts } from "../components/SecurityAlerts";
import { collectNotifications, NotificationCenter } from "../components/NotificationCenter";

export type Route =
  | { name: "home" } | { name: "send"; to?: string; amount?: string; token?: string } | { name: "review"; review: ReviewView; to: string; amount: string; token?: string }
  | { name: "sent"; sent: SentView; review: ReviewView } | { name: "swap"; tokenIn?: string; tokenOut?: string; amount?: string; slippageBps?: SlippageBps } | { name: "swapReview"; review: SwapReviewView; tokenIn: string; tokenOut: string; amount: string; slippageBps: SlippageBps } | { name: "swapSent"; sent: SwapSentView; review: SwapReviewView } | { name: "receive" } | { name: "activity" } | { name: "accounts" }
  | { name: "backup" } | { name: "settings" } | { name: "rotation" } | { name: "security"; accountId: string; cancel: boolean } | { name: "foreign" } | { name: "sites" } | { name: "tokenPolicy" } | { name: "connect" } | { name: "notifications" } | { name: "migration" };
export type Nav = (r: Route) => void;

type TabDef = { name: "home" | "activity" | "accounts" | "settings"; icon: IconName; label: string };
const TABS: TabDef[] = [
  { name: "home", icon: "home", label: "Home" },
  { name: "activity", icon: "activity", label: "Activity" },
  { name: "accounts", icon: "users", label: "Accounts" },
  { name: "settings", icon: "settings", label: "Settings" },
];

const NOTIF_READ_KEY = "pqNotifReadIds";
const SESSION_BALANCE_KEY = "pqBalanceCacheV1";

/** Set when the background opened this window to approve a site's request. */
const REQUEST_ID = (() => { const id = new URLSearchParams(location.search).get("request"); return id && /^[0-9a-f]{32}$/.test(id) ? id : null; })();
const IS_FULL_TAB = new URLSearchParams(location.search).get("tab") === "1";

export function PopupApp() {
  const [state, setState] = useState<StateView | null>(null);
  const [route, setRoute] = useState<Route>({ name: "home" });
  const [view, setView] = useState<AccountView | null>(null);
  const [cachedBalanceWei, setCachedBalanceWei] = useState<string | null>(null);
  const [viewLoading, setViewLoading] = useState(true);
  const [viewRefreshing, setViewRefreshing] = useState(false);
  const [viewError, setViewError] = useState<string | null>(null);
  const viewReqRef = useRef(0);
  const activeAccountRef = useRef<string | null>(null);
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

  const loadView = useCallback(async (opts?: { background?: boolean }) => {
    const reqId = ++viewReqRef.current;
    const expectedAccount = activeAccountRef.current;
    if (opts?.background) setViewRefreshing(true);
    else setViewLoading(true);
    try {
      const next = await api({ type: "getAccountView" });
      if (reqId !== viewReqRef.current) return;
      if (expectedAccount && next.id !== expectedAccount) return;
      setView(next);
      // Keep the fallback in step with the latest good read, so a later failed refresh falls back to it, not to the
      // older value read from session storage when the popup opened.
      if (next.balanceWei !== null) setCachedBalanceWei(next.balanceWei);
      setViewError(next.balanceWei === null ? "Couldn't load balance from the network." : null);
    } catch (err) {
      if (reqId !== viewReqRef.current) return;
      setViewError(errorText(err));
    } finally {
      if (reqId === viewReqRef.current) {
        setViewLoading(false);
        setViewRefreshing(false);
      }
    }
  }, []);
  useEffect(() => {
    const nextAcct = state?.activeAccountId ?? null;
    if (!unlocked) {
      activeAccountRef.current = null;
      viewReqRef.current++;
      setView(null);
      setCachedBalanceWei(null);
      setViewLoading(false);
      setViewRefreshing(false);
      setViewError(null);
      setSecAlerts([]);
      return;
    }
    const switched = activeAccountRef.current !== null && activeAccountRef.current !== nextAcct;
    activeAccountRef.current = nextAcct;
    if (switched) {
      setView(null);
      setCachedBalanceWei(null);
      setViewError(null);
      setViewLoading(true);
    }
    // Hydrate last cached balance from session storage immediately so popup open shows a number at 0ms.
    if (nextAcct) {
      void chrome.storage?.session?.get(SESSION_BALANCE_KEY).then((got) => {
        if (activeAccountRef.current !== nextAcct) return;
        const snap = (got?.[SESSION_BALANCE_KEY] as Record<string, { balanceWei?: string | null }> | undefined)?.[nextAcct];
        if (snap?.balanceWei) setCachedBalanceWei(snap.balanceWei);
      }).catch(() => undefined);
    }
    void loadView({ background: !switched && (view !== null || cachedBalanceWei !== null) });
    const loadAlerts = () => api({ type: "getSecurityAlerts" }).then((r) => setSecAlerts(r.alerts), () => undefined);
    void loadAlerts();
    const t = setInterval(() => void loadView({ background: true }), 8000);
    const t2 = setInterval(loadAlerts, 10000);
    return () => { clearInterval(t); clearInterval(t2); };
  }, [unlocked, state?.activeAccountId, loadView]);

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

  if (!state) return <div className="app center"><Logo size={56} /></div>;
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
  const tab = TABS.some((t) => t.name === route.name) ? route.name : null;

  return (
    <div className="app">
      <header className="topbar">
        <button type="button" className="acct-pill" onClick={() => nav({ name: "accounts" })} data-testid="account-pill">
          <span className="acct-avatar"><img src="/icons/icon-48.png" width={28} height={28} alt="" /></span>
          <span className="acct-name-row">
            <span className="acct-name">{view?.label ?? "…"}</span>
            <Icon name="chevronDown" size={14} className="acct-chev" />
          </span>
        </button>
        <div className="topbar-actions">
          {!IS_FULL_TAB && (
            <button
              type="button"
              className="lock-circle"
              onClick={() => {
                const url = chrome.runtime?.getURL?.("popup.html?tab=1") ?? "popup.html?tab=1";
                chrome.tabs?.create?.({ url });
              }}
              aria-label="Open in tab"
              title="Open in tab"
              data-testid="open-in-tab"
            >
              <Icon name="expand" size={15} />
            </button>
          )}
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
        {route.name === "home" && <Home view={view} cachedBalanceWei={cachedBalanceWei} viewLoading={viewLoading} viewRefreshing={viewRefreshing} viewError={viewError} onRetryView={() => void loadView()} state={state} nav={nav} />}
        {route.name === "send" && <SendForm view={view} state={state} nav={nav} initialTo={route.to} initialAmount={route.amount} initialToken={route.token} />}
        {route.name === "review" && <Review review={route.review} nav={nav} to={route.to} amount={route.amount} token={route.token} />}
        {route.name === "sent" && <Sent sent={route.sent} review={route.review} nav={nav} />}
        {route.name === "swap" && <SwapForm view={view} state={state} nav={nav} initialTokenIn={route.tokenIn} initialTokenOut={route.tokenOut} initialAmount={route.amount} initialSlippageBps={route.slippageBps} />}
        {route.name === "swapReview" && <SwapReview review={route.review} nav={nav} tokenIn={route.tokenIn} tokenOut={route.tokenOut} amount={route.amount} slippageBps={route.slippageBps} />}
        {route.name === "swapSent" && <SwapSent sent={route.sent} review={route.review} nav={nav} />}
        {route.name === "receive" && <Receive view={view} nav={nav} />}
        {route.name === "activity" && <Activity />}
        {route.name === "accounts" && <Accounts onChange={() => { void refresh(); void loadView(); }} onMigrate={() => nav({ name: "migration" })} />}
        {route.name === "backup" && <Backup state={state} nav={nav} view={view} />}
        {route.name === "settings" && <Settings nav={nav} onSaved={refresh} onLock={lock} />}
        {route.name === "rotation" && <Rotation nav={nav} state={state} onDone={loadView} />}
        {route.name === "foreign" && <ForeignSigner nav={nav} />}
        {route.name === "sites" && <ConnectedSites nav={nav} />}
        {route.name === "tokenPolicy" && <TokenPolicy nav={nav} />}
        {route.name === "migration" && <Migration nav={nav} />}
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
      <nav className="tabbar" aria-label="Main navigation">
        {TABS.map((t) => (
          <button type="button" key={t.name} className={tab === t.name ? "tab-btn on" : "tab-btn"} onClick={() => nav({ name: t.name })} data-testid={`tab-${t.name}`} aria-label={t.label} title={t.label}>
            <Icon name={t.icon} size={16} />
            <span>{t.label}</span>
          </button>
        ))}
      </nav>
      <ToastHost />
    </div>
  );
}
