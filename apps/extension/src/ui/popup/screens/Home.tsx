import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { urgencyOf, type AccountView, type StateView, type TokenBalanceView } from "../../../shared/messages";
import { api, errorText } from "../../api";
import { foreignSlotsText, leafHomeSummary, rotationUrgency } from "../../copy";
import { formatCompactUnits, formatUnits, shortAddress } from "../../../shared/validate";
import { isUnverifiedToken } from "../../../shared/tokens";
import { resolveBalanceDisplay } from "../../../shared/balanceState";
import { copyWithAutoClear } from "../../clipboard";
import { Icon } from "../../components/Icon";
import { TokenIcon } from "../../components/TokenIcon";
import { Button, Countdown, CopyButton, LeafRing, Notice, toast } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { SecurityAlerts } from "../../components/SecurityAlerts";

export function Home({ view, cachedBalanceWei = null, viewLoading = false, viewRefreshing = false, viewError = null, onRetryView, state, nav }: { view: AccountView | null; cachedBalanceWei?: string | null; viewLoading?: boolean; viewRefreshing?: boolean; viewError?: string | null; onRetryView?: () => void; state: StateView; nav: Nav }) {
  const leaf = view?.leaf;
  const status = view?.status ?? null;
  const phase = status?.rotation.phase;
  const [foreign, setForeign] = useState<number[]>([]);
  const [pausedOther, setPausedOther] = useState(false);
  const [tokens, setTokens] = useState<TokenBalanceView[] | null>(null);
  const [tokensLoading, setTokensLoading] = useState(true);
  const [tokensRefreshing, setTokensRefreshing] = useState(false);
  const [tokensError, setTokensError] = useState<string | null>(null);
  const tokenReqRef = useRef(0);
  const [addingToken, setAddingToken] = useState(false);
  const [tokenAddr, setTokenAddr] = useState("");
  const [tokenErr, setTokenErr] = useState<string | null>(null);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [editingLimit, setEditingLimit] = useState(false);
  const [limitVal, setLimitVal] = useState("");
  const [limitErr, setLimitErr] = useState<string | null>(null);
  const [limitBusy, setLimitBusy] = useState(false);
  const loadTokens = useCallback((opts?: { background?: boolean }) => {
    const reqId = ++tokenReqRef.current;
    if (opts?.background) setTokensRefreshing(true);
    else setTokensLoading(true);
    setTokensError(null);
    api({ type: "listTokenBalances" }).then(
      (list) => {
        if (reqId !== tokenReqRef.current) return;
        setTokens(list);
        const allMissing = list.length > 0 && list.every((t) => t.balanceRaw === null);
        setTokensError(allMissing ? "Couldn't load token balances from the network." : null);
      },
      (err) => {
        if (reqId !== tokenReqRef.current) return;
        setTokensError(errorText(err));
      },
    ).finally(() => {
      if (reqId === tokenReqRef.current) {
        setTokensLoading(false);
        setTokensRefreshing(false);
      }
    });
  }, []);
  useEffect(() => {
    setTokens(null);
    setTokensError(null);
    loadTokens();
  }, [state.activeAccountId, loadTokens]);
  useEffect(() => {
    const loadAlert = () => api({ type: "getForeignLeafAlert" }).then((a) => {
      setForeign(a.flagged);
      setPausedOther(a.flagged.length === 0 && (a.unverified.length > 0 || a.rpcDisagreement));
    }, () => undefined);
    void loadAlert();
    const t = setInterval(loadAlert, 15_000);
    return () => { clearInterval(t); };
  }, [state.activeAccountId]);
  const balanceDisplay = resolveBalanceDisplay({
    loading: viewLoading || (!view && !viewError),
    refreshing: viewRefreshing || (cachedBalanceWei !== null && view === null),
    error: viewError,
    balanceWei: view?.balanceWei ?? null,
    cachedBalanceWei,
  });
  const urgency = leaf ? rotationUrgency(urgencyOf(leaf)) : null;
  const urgentRotation = leaf?.warn && urgency && urgencyOf(leaf) === "now" && phase === "not-proposed";

  return (
    <div className="screen stack">
      {/* Critical security alerts always stay prominent */}
      <SecurityAlerts locked={false} compact onOpenNotifications={() => nav({ name: "notifications" })} />
      {pausedOther && (
        <Notice tone="warn" title="Sends paused: key use not verified" icon="alert" action={<button type="button" className="link strong" onClick={() => nav({ name: "foreign" })} data-testid="unverified-cta-home">Open security review →</button>}>
          <span data-testid="unverified-home">The wallet couldn't confirm who used some of this key's one-time keys, or its network sources disagree. Ordinary sends are paused until that is resolved; key rotation still works.</span>
        </Notice>
      )}
      {foreign.length > 0 && (
        <Notice tone="danger" title="Sends paused: key used elsewhere" icon="alert" action={<button type="button" className="link strong" onClick={() => nav({ name: "foreign" })} data-testid="foreign-cta-home">Open security review →</button>}>
          <span data-testid="foreign-home">Sends are paused because this wallet was used on another device: the chain shows {foreignSlotsText(foreign)} of this key used by a transaction this wallet didn't sign. If that was your other device, open Security review and choose "It was my other device" to resume safely. Key rotation still works.</span>
        </Notice>
      )}
      {(phase === "foreign-pending" || phase === "foreign-half-pending") && (
        <Notice tone="danger" title="Key change you didn't start" icon="alert" action={<button type="button" className="link strong" onClick={() => nav({ name: "rotation" })} data-testid="foreign-cta">Review and cancel it →</button>}>
          Someone proposed a new signing key for this account. If it wasn't you, your key may be exposed. Cancel it before{" "}
          {status?.rotation.executeAfter ? <Countdown until={status.rotation.executeAfter} chainTime={status.rotation.chainTime} /> : "it activates"}.
        </Notice>
      )}
      {status && !status.keyHeld && (
        <Notice tone="danger" title="Signing blocked" icon="alert" action={<button type="button" className="link strong" onClick={() => nav({ name: "backup" })} data-testid="missing-key-restore">Restore your newest backup →</button>}>The account's on-chain key isn't one this wallet holds. Restore your newest backup.</Notice>
      )}
      {urgentRotation && leaf && urgency && (
        <Notice tone="danger" title={urgency.title + ": signing keys running low"} icon="key" action={<button type="button" className="link strong" onClick={() => nav({ name: "rotation" })} data-testid="rotate-cta">Rotate key →</button>}>
          {leaf.remaining} ordinary one-time signatures left. Start a rotation now.
        </Notice>
      )}

      <section className="balance-card">
        <div className="bc-head">
          <span className="bc-label">Balance</span>
          <span className="bc-net"><i className="dot" />QMS Testnet 2</span>
        </div>
        <div className="balance" data-testid="balance">
          {balanceDisplay.kind === "loading" && (
            <span className="balance-loading" data-testid="balance-loading">
              <span className="skeleton" />
              <span className="micro">Loading…</span>
            </span>
          )}
          {balanceDisplay.kind === "value" && (() => {
            const exactQms = formatUnits(BigInt(balanceDisplay.wei), 18, 18);
            const compactQms = formatCompactUnits(BigInt(balanceDisplay.wei), 6, 18);
            return (
            <span className="balance-value-wrap">
              <span
                className="balance-num"
                title={exactQms + " QMS (click to copy exact)"}
                onClick={() => { void copyWithAutoClear(exactQms).then(() => { toast("Copied exact balance: " + exactQms + " QMS"); }, () => undefined); }}
              >{compactQms}<span className="unit">QMS</span></span>
              {balanceDisplay.refreshing && <span className="micro balance-status" data-testid="balance-updating">Updating…</span>}
              {!balanceDisplay.refreshing && balanceDisplay.staleError && onRetryView && (
                <span className="balance-inline-err">
                  <span className="micro">Couldn&apos;t refresh</span>
                  <button type="button" className="link accent-link" onClick={onRetryView} data-testid="balance-retry">Retry</button>
                </span>
              )}
            </span>
            );
          })()}
          {balanceDisplay.kind === "error" && (
            <span className="balance-error" data-testid="balance-error">
              <span className="muted">Couldn&apos;t load balance</span>
              {onRetryView && (
                <button type="button" className="retry-btn" onClick={onRetryView} data-testid="balance-retry">
                  <Icon name="refresh" size={12} />
                  <span>Retry</span>
                </button>
              )}
            </span>
          )}
        </div>
        <div className="bc-foot">
          <span className="bc-holder">{view?.label ?? "PQ Account"}</span>
          <span className="bc-addr-group">
            <span className="mono bc-addr" title={view?.address}>{view ? shortAddress(view.address) : "…"}</span>
            {view && <CopyButton value={view.address} compact label="Copy address" />}
          </span>
        </div>
      </section>

      <div className="actions-grid">
        <button type="button" className="action-tile" onClick={() => nav({ name: "send" })} data-testid="go-send">
          <span className="action-disc"><Icon name="send" size={16} /></span>
          <span>Send</span>
        </button>
        <button type="button" className="action-tile" onClick={() => nav({ name: "receive" })} data-testid="go-receive">
          <span className="action-disc"><Icon name="receive" size={16} /></span>
          <span>Receive</span>
        </button>
        <button type="button" className="action-tile" onClick={() => nav({ name: "swap" })} data-testid="go-swap">
          <span className="action-disc"><Icon name="swap" size={16} /></span>
          <span>Swap</span>
        </button>
        <button type="button" className="action-tile" onClick={() => nav({ name: "connect" })} data-testid="go-connect">
          <span className="action-disc"><Icon name="link" size={16} /></span>
          <span>Connect</span>
        </button>
      </div>

      {!state.backupDone && (
        <button type="button" className="status-strip warn" onClick={() => nav({ name: "backup" })} data-testid="backup-strip">
          <Icon name="shield" size={15} />
          <span>Back up your wallet to enable sending</span>
          <Icon name="chevronRight" size={15} />
        </button>
      )}
      {phase === "ready" && status && (
        <button type="button" className="status-strip info" onClick={() => nav({ name: "rotation" })}>
          <Icon name="key" size={15} />
          <span>New signing key ready to activate</span>
          <Icon name="chevronRight" size={15} />
        </button>
      )}
      {phase === "proposed" && status && status.rotation.executeAfter && (
        <button type="button" className="status-strip info" onClick={() => nav({ name: "rotation" })}>
          <Icon name="key" size={15} />
          <span>Key rotation pending · <Countdown until={status.rotation.executeAfter} chainTime={status.rotation.chainTime} /></span>
          <Icon name="chevronRight" size={15} />
        </button>
      )}

      <section className="section-block" data-testid="tokens-card">
        <div className="section-head">
          <h3>Tokens</h3>
          <button type="button" className="link accent-link" onClick={() => { setAddingToken((x) => !x); setTokenErr(null); }} data-testid="token-add-open">{addingToken ? "Close" : "+ Add"}</button>
        </div>
        {addingToken && (
          <form className="card tight inline-form stack-sm" onSubmit={async (e: FormEvent) => {
            e.preventDefault();
            if (!tokenAddr.trim() || tokenBusy) return;
            setTokenBusy(true); setTokenErr(null);
            try {
              const added = await api({ type: "addToken", address: tokenAddr.trim() });
              setTokens((cur) => cur ? [...cur, added] : [added]);
              setTokenAddr(""); setAddingToken(false);
              toast("Added " + added.symbol);
            } catch (err) { setTokenErr(errorText(err)); }
            finally { setTokenBusy(false); }
          }}>
            <input className="mono sm" value={tokenAddr} onChange={(e) => setTokenAddr(e.target.value)} placeholder="ERC-20 contract address (0x…)" autoComplete="off" spellCheck={false} data-testid="token-address" />
            {tokenErr && <span className="field-err" data-testid="token-error">{tokenErr}</span>}
            <Button type="submit" variant="soft" busy={tokenBusy} disabled={!tokenAddr.trim()} data-testid="token-add-submit">Add token</Button>
          </form>
        )}
        <div className="token-list">
          {(tokens ? [...tokens].sort((a, b) => (BigInt(b.balanceRaw ?? "0") > 0n ? 1 : 0) - (BigInt(a.balanceRaw ?? "0") > 0n ? 1 : 0)) : []).map((t) => (
            <div className="token-row token-row-send" key={t.address} data-testid="token-row" role="button" tabIndex={0} title={"Send " + t.symbol} onClick={() => nav({ name: "send", token: t.address })} onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); nav({ name: "send", token: t.address }); } }}>
              <span className="token-left">
                <TokenIcon symbol={t.symbol} size={34} unverified={isUnverifiedToken(t.address)} />
                <span className="token-meta">
                  <strong className="token-sym">{t.symbol}</strong>
                  <span className="micro">{isUnverifiedToken(t.address) ? "Unverified · " + shortAddress(t.address) + " · " + t.name : t.name}</span>
                </span>
              </span>
              <span className="token-right">
                <span className="mono token-bal" data-testid={"token-bal-" + t.symbol} title={t.balanceRaw === null ? undefined : formatUnits(BigInt(t.balanceRaw), t.decimals, t.decimals) + " " + t.symbol}>{t.balanceRaw === null ? "—" : formatCompactUnits(BigInt(t.balanceRaw), Math.min(6, t.decimals), t.decimals)}</span>
                {t.custom && (
                  <button type="button" className="icon-btn sm-btn" title="Remove token" aria-label={"Remove " + t.symbol} data-testid="token-remove" onClick={async (e) => {
                    e.stopPropagation();
                    try { setTokens(await api({ type: "removeToken", address: t.address })); toast("Removed " + t.symbol); } catch (err) { toast(errorText(err)); }
                  }}><Icon name="x" size={14} /></button>
                )}
              </span>
            </div>
          ))}
          {!tokens && tokensLoading && <span className="micro" data-testid="tokens-loading">Loading tokens…</span>}
          {tokensRefreshing && tokens && <span className="micro" data-testid="tokens-updating">Updating token balances…</span>}
          {tokensError && (
            <div className="inline-retry" data-testid="tokens-error">
              <span className="micro">{tokensError}</span>
              <button type="button" className="link accent-link" onClick={() => loadTokens({ background: !!tokens })} data-testid="tokens-retry">Retry</button>
            </div>
          )}
        </div>
      </section>

      {status && (
        <section className="card tight stack-sm" data-testid="limit-card">
          <div className="row">
            <span className="row-k" data-testid="limit-label">Daily limit (native QMS only)</span>
            <span className="row-v mono limit-head">
              {formatUnits(BigInt(status.dailyLimitWei), 6)} QMS
              {status.deployed && !editingLimit && (
                <button type="button" className="link" onClick={() => { setLimitVal(formatUnits(BigInt(status.dailyLimitWei), 18).replace(/,/g, "")); setLimitErr(null); setEditingLimit(true); }} data-testid="limit-edit">Edit</button>
              )}
            </span>
          </div>
          <div className="row"><span className="row-k">Remaining today</span><span className="row-v mono" data-testid="limit-left">{formatUnits(BigInt(status.remainingTodayWei), 6)} QMS</span></div>
          <div className="bar"><div style={{ width: `${pct(status.remainingTodayWei, status.dailyLimitWei)}%` }} /></div>
          {status.pendingDailyLimit && status.pendingDailyLimit.executeAfter > status.rotation.chainTime && (
            <div className="row">
              <span className="micro">Increase to <b>{formatUnits(BigInt(status.pendingDailyLimit.valueWei), 6)} QMS</b> in <Countdown until={status.pendingDailyLimit.executeAfter} chainTime={status.rotation.chainTime} /></span>
              <button type="button" className="link" disabled={limitBusy} data-testid="limit-cancel" onClick={async () => {
                setLimitBusy(true); setLimitErr(null);
                try { await api({ type: "cancelDailyLimitIncrease" }); toast("Daily limit increase cancelled"); }
                catch (err) { setLimitErr(errorText(err)); }
                finally { setLimitBusy(false); }
              }}>Cancel</button>
            </div>
          )}
          {editingLimit && (
            <form className="inline-form stack-sm" onSubmit={async (e: FormEvent) => {
              e.preventDefault();
              if (!limitVal.trim() || limitBusy) return;
              setLimitBusy(true); setLimitErr(null);
              try {
                await api({ type: "setDailyLimit", dailyLimit: limitVal.trim() });
                setEditingLimit(false);
                toast("Daily limit update sent");
              } catch (err) { setLimitErr(errorText(err)); }
              finally { setLimitBusy(false); }
            }}>
              <input className="mono sm" value={limitVal} onChange={(e) => setLimitVal(e.target.value)} placeholder="New daily limit in QMS (e.g. 10)" inputMode="decimal" data-testid="limit-input" />
              <span className="micro">Lowering takes effect immediately. Raising takes 48 hours for security. Uses 1 LMS key.</span>
              {limitErr && <span className="field-err" data-testid="limit-error">{limitErr}</span>}
              <div className="btn-row">
                <Button variant="ghost" onClick={() => setEditingLimit(false)}>Cancel</Button>
                <Button type="submit" busy={limitBusy} disabled={!limitVal.trim()} data-testid="limit-save">Save limit</Button>
              </div>
            </form>
          )}
          <span className="micro" data-testid="limit-scope">Caps native QMS sends only. Sends to allowlisted targets and ERC-20 or NFT transfers are not capped by this limit.</span>
          <span className="micro">{status.deployed ? "Resets at 00:00 UTC. Enforced on chain." : "Deploys with your first send. Editable once deployed."}</span>
        </section>
      )}

      <section className="card leaf-card" data-testid="leaf-card">
        {leaf ? <LeafRing used={leaf.used} total={leaf.total} /> : <span className="skeleton ring-skel" />}
        <div className="leaf-copy">
          <strong>Post-quantum signing keys</strong>
          <p className="micro" data-testid="leaf-summary">{leaf ? leafHomeSummary(leaf) : "Checking…"}</p>
          {leaf && <p className="micro" data-testid="leaf-used">{leaf.used} of {leaf.total} keys used.</p>}
          <div className="leaf-links">
            <button type="button" className="link" onClick={() => nav({ name: "rotation" })} data-testid="open-rotation">Manage rotation →</button>
          </div>
        </div>
      </section>
    </div>
  );
}

function pct(rem: string, max: string): number {
  const r = BigInt(rem), m = BigInt(max);
  if (m <= 0n) return 100;
  return Number((r * 100n) / m);
}
