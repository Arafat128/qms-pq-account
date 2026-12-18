import { useCallback, useEffect, useState, type FormEvent } from "react";
import { urgencyOf, type AccountView, type StateView, type TokenBalanceView } from "../../../shared/messages";
import { api, errorText } from "../../api";
import { foreignSlotsText, rotationUrgency } from "../../copy";
import { formatUnits, shortAddress } from "../../../shared/validate";
import { Icon } from "../../components/Icon";
import { Button, Countdown, CopyButton, LeafRing, Notice, toast } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { SecurityAlerts } from "../../components/SecurityAlerts";

export function Home({ view, state, nav }: { view: AccountView | null; state: StateView; nav: Nav }) {
  const leaf = view?.leaf;
  const status = view?.status ?? null;
  const phase = status?.rotation.phase;
  const [foreign, setForeign] = useState<number[]>([]);
  const [pausedOther, setPausedOther] = useState(false);
  const [tokens, setTokens] = useState<TokenBalanceView[] | null>(null);
  const [addingToken, setAddingToken] = useState(false);
  const [tokenAddr, setTokenAddr] = useState("");
  const [tokenErr, setTokenErr] = useState<string | null>(null);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [editingLimit, setEditingLimit] = useState(false);
  const [limitVal, setLimitVal] = useState("");
  const [limitErr, setLimitErr] = useState<string | null>(null);
  const [limitBusy, setLimitBusy] = useState(false);
  const loadTokens = useCallback(() => {
    api({ type: "listTokenBalances" }).then(setTokens, () => undefined);
  }, []);
  useEffect(() => { setTokens(null); loadTokens(); }, [view?.id, loadTokens]);
  useEffect(() => {
    const load = () => api({ type: "getForeignLeafAlert" }).then((a) => setForeign(a.flagged), () => undefined);
    const loadOther = () => api({ type: "getForeignLeafAlert" }).then((a) => setPausedOther(a.flagged.length === 0 && (a.unverified.length > 0 || a.rpcDisagreement)), () => undefined);
    void loadOther();
    const t2 = setInterval(loadOther, 15_000);
    void load();
    const t = setInterval(load, 15_000);
    return () => { clearInterval(t); clearInterval(t2); };
  }, [view?.id]);
  const urgency = leaf ? rotationUrgency(urgencyOf(leaf)) : null;
  const urgentRotation = leaf?.warn && urgency && urgencyOf(leaf) === "now" && phase === "not-proposed";

  return (
    <div className="screen stack">
      {/* Critical security alerts always stay prominent */}
      <SecurityAlerts locked={false} />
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
        <Notice tone="danger" title="Signing blocked" icon="alert">The account's on-chain key isn't one this wallet holds. Restore your newest backup.</Notice>
      )}
      {urgentRotation && leaf && urgency && (
        <Notice tone="danger" title={urgency.title + ": signing keys running low"} icon="key" action={<button type="button" className="link strong" onClick={() => nav({ name: "rotation" })} data-testid="rotate-cta">Rotate key →</button>}>
          {leaf.remaining} ordinary one-time signatures left. Start a rotation now.
        </Notice>
      )}

      {/* Hero balance card */}
      <section className="balance-card">
        <div className="bc-head">
          <span className="eyebrow">Total Balance</span>
          <span className="chip"><Icon name="atom" size={12} />Post-quantum</span>
        </div>
        <div className="balance" data-testid="balance">
          {view ? (view.balanceWei === null ? <span className="muted">Unavailable</span> : <>{formatUnits(BigInt(view.balanceWei), 6)}<span className="unit">QMS</span></>) : <span className="skeleton" />}
        </div>
        <div className="addr-row">
          <span className="mono addr" title={view?.address}>{view ? shortAddress(view.address) : "…"}</span>
          {view && <CopyButton value={view.address} compact label="Copy address" />}
          <button type="button" className="copy compact" onClick={() => nav({ name: "receive" })} aria-label="Show QR code"><Icon name="qr" size={14} /></button>
        </div>
        <div className="actions">
          <button type="button" className="action" onClick={() => nav({ name: "send" })} data-testid="go-send"><span><Icon name="arrowUpRight" size={18} /></span>Send</button>
          <button type="button" className="action" onClick={() => nav({ name: "receive" })} data-testid="go-receive"><span><Icon name="arrowDownLeft" size={18} /></span>Receive</button>
          <button type="button" className="action" onClick={() => nav({ name: "connect" })} data-testid="go-connect"><span><Icon name="link" size={18} /></span>Connect</button>
          <button type="button" className="action" onClick={() => nav({ name: "backup" })} data-testid="go-backup"><span><Icon name="shield" size={18} /></span>Backup</button>
        </div>
      </section>

      {/* Compact inline status strip for non-critical action items (full details in Notification Center) */}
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

      {/* Tokens */}
      <section className="card tight stack-sm" data-testid="tokens-card">
        <div className="row">
          <span className="eyebrow">Assets</span>
          <button type="button" className="link" onClick={() => { setAddingToken((x) => !x); setTokenErr(null); }} data-testid="token-add-open">{addingToken ? "Close" : "+ Add token"}</button>
        </div>
        {addingToken && (
          <form className="inline-form stack-sm" onSubmit={async (e: FormEvent) => {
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
            <div className="token-row" key={t.address} data-testid="token-row">
              <span className="token-left">
                <span className="token-badge">{t.symbol.slice(0, 2)}</span>
                <span className="token-meta">
                  <strong className="token-sym">{t.symbol}</strong>
                  <span className="micro">{t.name}</span>
                </span>
              </span>
              <span className="token-right">
                <span className="mono token-bal" data-testid={"token-bal-" + t.symbol}>{t.balanceRaw === null ? "—" : formatUnits(BigInt(t.balanceRaw), Math.min(6, t.decimals), t.decimals)}</span>
                {t.custom && (
                  <button type="button" className="icon-btn sm-btn" title="Remove token" aria-label={"Remove " + t.symbol} data-testid="token-remove" onClick={async () => {
                    try { setTokens(await api({ type: "removeToken", address: t.address })); toast("Removed " + t.symbol); } catch (err) { toast(errorText(err)); }
                  }}><Icon name="x" size={14} /></button>
                )}
              </span>
            </div>
          ))}
          {!tokens && <span className="micro">Loading assets…</span>}
        </div>
      </section>

      {/* Daily limit */}
      {status && (
        <section className="card tight stack-sm" data-testid="limit-card">
          <div className="row">
            <span className="row-k">Daily limit</span>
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
          <span className="micro">{status.deployed ? "Resets at 00:00 UTC. Enforced on chain." : "Deploys with your first send. Editable once deployed."}</span>
        </section>
      )}

      {/* One-time keys */}
      <section className="card leaf-card" data-testid="leaf-card">
        {leaf ? <LeafRing used={leaf.used} total={leaf.total} /> : <span className="skeleton ring-skel" />}
        <div className="leaf-copy">
          <strong>Post-quantum signing keys</strong>
          <p className="micro">{leaf ? `${leaf.remaining} one-time signatures left.` : "Checking…"}</p>
          <button type="button" className="link" onClick={() => nav({ name: "rotation" })} data-testid="open-rotation">Manage key rotation →</button>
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
