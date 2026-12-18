import { useCallback, useEffect, useState, type FormEvent } from "react";
import { urgencyOf, type AccountView, type StateView, type TokenBalanceView } from "../../../shared/messages";
import { api, errorText } from "../../api";
import { foreignSlotsText, rotationUrgency } from "../../copy";
import { formatUnits, shortAddress } from "../../../shared/validate";
import { Icon } from "../../components/Icon";
import { Button, Countdown, CopyButton, LeafRing, Notice, toast } from "../../components/ui";
import { recoveryLines } from "../../copy";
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
  return (
    <div className="screen stack">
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

      <section className="balance-card">
        <div className="bc-head">
          <span className="eyebrow">Balance</span>
          <span className="chip"><Icon name="atom" size={13} />Post-quantum</span>
        </div>
        <div className="balance" data-testid="balance">
          {view ? (view.balanceWei === null ? <span className="muted">Unavailable</span> : <>{formatUnits(BigInt(view.balanceWei), 6)}<span className="unit">QMS</span></>) : <span className="skeleton" />}
        </div>
        <div className="addr-row">
          <span className="mono addr" title={view?.address}>{view ? shortAddress(view.address) : "…"}</span>
          {view && <CopyButton value={view.address} compact label="Copy address" />}
          <button type="button" className="copy compact" onClick={() => nav({ name: "receive" })} aria-label="Show QR code"><Icon name="qr" size={15} /></button>
        </div>
        <div className="actions">
          <button type="button" className="action" onClick={() => nav({ name: "send" })} data-testid="go-send"><span><Icon name="send" /></span>Send</button>
          <button type="button" className="action" onClick={() => nav({ name: "receive" })} data-testid="go-receive"><span><Icon name="receive" /></span>Receive</button>
          <button type="button" className="action" onClick={() => nav({ name: "connect" })} data-testid="go-connect"><span><Icon name="link" /></span>Connect</button>
          <button type="button" className="action" onClick={() => nav({ name: "backup" })} data-testid="go-backup"><span><Icon name="shield" /></span>Backup</button>
        </div>
      </section>

      {!state.backupDone && (
        <Notice tone="danger" title="Back up your wallet" icon="shield">
          Your encrypted backup is the only way to recover this wallet. Sending is locked until you make one.
          <button type="button" className="link strong" onClick={() => nav({ name: "backup" })}>Back up now →</button>
        </Notice>
      )}

      {state.backupDone && state.backupStale && (
        <Notice tone="warn" title="Backup out of date" icon="shield" action={<button type="button" className="link strong" onClick={() => nav({ name: "backup" })}>Update backup →</button>}>
          A key or account was added since your last backup. Older backups can't restore it.
        </Notice>
      )}

      {state.recovery && (
        <Notice tone="warn" title="Keys skipped for safety" icon="key">
          <span data-testid="recovery-home">{recoveryLines(state.recovery).join(" ")}</span>
        </Notice>
      )}
      {state.restoredDevice && (
        <Notice tone="warn" title="Use one device at a time" icon="alert">
          This wallet was restored from a backup. Never sign from two devices with the same backup: their one-time keys could collide. Stop using the other copy.
        </Notice>
      )}

      {phase === "half-pending" && (
        <Notice tone="warn" title="Key rotation stuck" icon="key" action={<button type="button" className="link strong" onClick={() => nav({ name: "rotation" })}>Open key rotation →</button>}>
          Your proposal was recorded but its security delay never started. Cancel it and propose again.
        </Notice>
      )}
      {(phase === "proposed" || phase === "ready") && status && (
        <Notice tone="info" title={phase === "ready" ? "New key ready to activate" : "Key rotation pending"} icon="key" action={<button type="button" className="link strong" onClick={() => nav({ name: "rotation" })}>Open key rotation →</button>}>
          {phase === "ready" ? "The security delay is over." : <>Activates in <Countdown until={status.rotation.executeAfter ?? 0} chainTime={status.rotation.chainTime} />.</>}
        </Notice>
      )}

      {leaf?.warn && urgency && phase === "not-proposed" && (
        <Notice tone={urgency.tone} title={urgency.title + ": signing keys running low"} icon="key" action={<button type="button" className="link strong" onClick={() => nav({ name: "rotation" })} data-testid="rotate-cta">Rotate key →</button>}>
          {leaf.remaining} ordinary one-time signatures left. Start a rotation now: it activates after a 48-hour security delay.
        </Notice>
      )}

      <section className="card tight stack-sm" data-testid="tokens-card">
        <div className="row">
          <span className="eyebrow">Tokens</span>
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
              <span className="token-meta">
                <strong className="token-sym">{t.symbol}</strong>
                <span className="micro">{t.name}</span>
              </span>
              <span className="token-right">
                <span className="mono token-bal" data-testid={"token-bal-" + t.symbol}>{t.balanceRaw === null ? "—" : formatUnits(BigInt(t.balanceRaw), Math.min(6, t.decimals), t.decimals)}</span>
                {t.custom && (
                  <button type="button" className="icon-btn" title="Remove token" aria-label={"Remove " + t.symbol} data-testid="token-remove" onClick={async () => {
                    try { setTokens(await api({ type: "removeToken", address: t.address })); toast("Removed " + t.symbol); } catch (err) { toast(errorText(err)); }
                  }}>×</button>
                )}
              </span>
            </div>
          ))}
          {!tokens && <span className="micro">Loading QMS Testnet 2 tokens…</span>}
        </div>
      </section>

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
          <div className="row"><span className="row-k">Left today</span><span className="row-v mono" data-testid="limit-left">{formatUnits(BigInt(status.remainingTodayWei), 6)} QMS</span></div>
          <div className="bar"><div style={{ width: `${pct(status.remainingTodayWei, status.dailyLimitWei)}%` }} /></div>
          {status.pendingDailyLimit && status.pendingDailyLimit.executeAfter > status.rotation.chainTime && (
            <div className="row" data-testid="limit-pending">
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
              <input className="mono sm" value={limitVal} onChange={(e) => setLimitVal(e.target.value)} placeholder="New daily limit in QMS (e.g. 0.5)" inputMode="decimal" data-testid="limit-input" />
              <span className="micro">Lowering takes effect immediately. Raising takes 48 hours for security. Uses 1 LMS key.</span>
              {limitErr && <span className="field-err" data-testid="limit-error">{limitErr}</span>}
              <div className="btn-row">
                <Button variant="ghost" onClick={() => setEditingLimit(false)}>Cancel</Button>
                <Button type="submit" busy={limitBusy} disabled={!limitVal.trim()} data-testid="limit-save">Save limit</Button>
              </div>
            </form>
          )}
          <span className="micro">{status.deployed ? "Resets at 00:00 UTC. Enforced by your smart account on chain." : "Your account deploys with your first send. The initial limit is built into its address and can be edited once deployed."}</span>
        </section>
      )}

      <section className="card leaf-card" data-testid="leaf-card">
        {leaf ? <LeafRing used={leaf.used} total={leaf.total} /> : <span className="skeleton ring-skel" />}
        <div className="leaf-text">
          <strong>One-time signing keys</strong>
          <p>Each transaction uses one LMS key that can never sign again. {leaf ? <><b>{leaf.remaining}</b> left for transactions.</> : null}</p>
          <div className="bar"><div style={{ width: leaf ? `${(leaf.used / leaf.total) * 100}%` : "0%" }} className={leaf?.warn ? "warn" : ""} /></div>
          <button type="button" className="link" onClick={() => nav({ name: "rotation" })}>Key rotation</button>
        </div>
      </section>

      <div className="foot-note"><Icon name="lock" size={13} />Auto-locks after {state.autoLockMinutes} min idle</div>
    </div>
  );
}

function pct(left: string, total: string): number {
  const t = BigInt(total);
  if (t === 0n) return 0;
  return Number((BigInt(left) * 1000n) / t) / 10;
}
