import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { AccountView, ReviewView, SentView, StateView, TokenBalanceView } from "../../../shared/messages";
import { txUrl } from "../../../shared/constants";
import { formatUnits, parseAmount, shortAddress, shortHash, validateAddress } from "../../../shared/validate";
import { isUnverifiedToken, parseTokenAmount } from "../../../shared/tokens";
import { api, ApiError, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { TokenIcon } from "../../components/TokenIcon";
import { AddressBlock, Button, CopyButton, Notice, Row } from "../../components/ui";
import { useNow, useSlowAfter } from "../../hooks";
import type { Nav } from "../PopupApp";
import { fundsNotice, LOOKALIKE_WARNING } from "../../copy";

function ScreenHead({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div className="screen-head">
      <button type="button" className="back-btn" onClick={onBack} aria-label="Back"><Icon name="back" size={17} /></button>
      <h2>{title}</h2>
    </div>
  );
}
export { ScreenHead };

const NATIVE = "native";
const positive = (raw: string | null) => raw !== null && BigInt(raw) > 0n;
const tokenText = (raw: string, decimals: number) => formatUnits(BigInt(raw), Math.min(6, decimals), decimals);

/** Plain decimal string for the Max button (no grouping, no rounding up). */
function plainUnits(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const frac = (raw % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return (raw / base).toString() + (frac ? "." + frac : "");
}

export function SendForm({ view, state, nav, initialTo = "", initialAmount = "", initialToken = NATIVE }: { view: AccountView | null; state: StateView; nav: Nav; initialTo?: string; initialAmount?: string; initialToken?: string }) {
  const [to, setTo] = useState(initialTo);
  const [amount, setAmount] = useState(initialAmount);
  const [asset, setAsset] = useState(initialToken);
  const [picking, setPicking] = useState(false);
  const [tokens, setTokens] = useState<TokenBalanceView[] | null>(null);
  const [tokensFailed, setTokensFailed] = useState(false);
  const [tokenReload, setTokenReload] = useState(0);
  const [adding, setAdding] = useState(false);
  const [addAddr, setAddAddr] = useState("");
  const [addErr, setAddErr] = useState<string | null>(null);
  const [addBusy, setAddBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState("");
  const [recovering, setRecovering] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api({ type: "listTokenBalances" }).then(
      (list) => { if (!cancelled) { setTokens(list); setTokensFailed(false); } },
      () => { if (!cancelled) { setTokens([]); setTokensFailed(true); } },
    );
    return () => { cancelled = true; };
  }, [view?.id, tokenReload]);
  const recoverPending = async () => {
    setRecovering(true);
    try {
      const r = await api({ type: "recoverPendingLedger" });
      setError(r.held ? "Rebuilt from chain. " + r.held + (r.held === 1 ? " earlier send is" : " earlier sends are") + " still waiting and stay reserved. Review your transaction again." : "Rebuilt from chain. Review your transaction again.");
      setErrorCode("");
    } catch (e) { setError(errorText(e)); setErrorCode(e instanceof ApiError ? e.code : ""); }
    finally { setRecovering(false); }
  };
  const selected = asset === NATIVE ? null : tokens?.find((t) => t.address.toLowerCase() === asset.toLowerCase()) ?? null;
  const decimals = selected ? selected.decimals : 18;
  const symbol = selected ? selected.symbol : "QMS";
  const addr = useMemo(() => (to.trim() ? validateAddress(to) : null), [to]);
  const parsed = useMemo(() => {
    if (!amount.trim()) return null;
    return selected ? parseTokenAmount(amount, selected.decimals) : parseAmount(amount);
  }, [amount, selected]);
  const amountError = amount.trim() && (parsed === null || parsed === 0n) ? "Enter a positive amount with up to " + decimals + " decimals" : null;
  const overBalance = !!selected && parsed !== null && selected.balanceRaw !== null && parsed > BigInt(selected.balanceRaw);
  const waking = useSlowAfter(busy);
  // Tokens with a balance, plus the one opened from Home or picked earlier, even if its balance is zero or unknown.
  const held = (tokens ?? []).filter((t) => positive(t.balanceRaw) || t.balanceRaw === null || t.address.toLowerCase() === asset.toLowerCase());
  const zeroCount = (tokens ?? []).length - (tokens ?? []).filter((t) => positive(t.balanceRaw) || t.balanceRaw === null).length;

  if (!state.backupDone) {
    return (
      <div className="screen stack">
        <ScreenHead title="Send" onBack={() => nav({ name: "home" })} />
        <div className="gate" data-testid="send-gate">
          <div className="gate-icon"><Icon name="shield" size={30} /></div>
          <h3>Back up before your first send</h3>
          <p>There's no recovery service. If this browser is lost, your encrypted backup file and its 12-word recovery phrase are the only way back in.</p>
          <Button icon="download" onClick={() => nav({ name: "backup" })}>Create encrypted backup</Button>
        </div>
      </div>
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!addr?.ok || !parsed) return;
    setBusy(true);
    setError(null);
    try {
      const review = selected
        ? await api({ type: "reviewTokenSend", token: selected.address, to: addr.address, amount: amount.trim() })
        : await api({ type: "reviewSend", to: addr.address, amount: amount.trim() });
      nav({ name: "review", review, to: addr.address, amount: amount.trim(), token: selected ? selected.address : undefined });
    } catch (err) {
      setError(errorText(err)); setErrorCode(err instanceof ApiError ? err.code : "");
    } finally {
      setBusy(false);
    }
  };

  const addToken = async () => {
    if (!addAddr.trim() || addBusy) return;
    setAddBusy(true); setAddErr(null);
    try {
      const added = await api({ type: "addToken", address: addAddr.trim() });
      setTokens((cur) => cur ? [...cur.filter((t) => t.address.toLowerCase() !== added.address.toLowerCase()), added] : [added]);
      setAsset(added.address); setAmount(""); setAddAddr(""); setAdding(false); setPicking(false);
    } catch (err) { setAddErr(errorText(err)); }
    finally { setAddBusy(false); }
  };

  const pick = (a: string) => { setAsset(a); setAmount(""); setPicking(false); setError(null); };

  return (
    <form className="screen stack" onSubmit={submit}>
      <ScreenHead title={selected ? "Send " + selected.symbol : asset === NATIVE ? "Send QMS" : "Send"} onBack={() => nav({ name: "home" })} />
      <div className="field">
        <span className="field-label">Asset</span>
        <button type="button" className="from-card asset-btn" onClick={() => setPicking((x) => !x)} aria-expanded={picking} data-testid="asset-picker">
          <TokenIcon symbol={symbol} size={36} unverified={!!selected && isUnverifiedToken(selected.address)} />
          <span className="from-meta">
            <strong>{symbol}</strong>
            <span className="muted mono">
              {selected
                ? (selected.balanceRaw === null ? "Balance unavailable" : tokenText(selected.balanceRaw, selected.decimals) + " " + selected.symbol + " available")
                : (view?.balanceWei ? formatUnits(BigInt(view.balanceWei), 6) + " QMS available" : "QMS Testnet 2")}
            </span>
          </span>
          <span className="asset-change">{picking ? "Close" : "Change"}</span>
        </button>
        {picking && (
          <div className="token-list asset-list" data-testid="asset-list">
            <button type="button" className="token-row asset-row" onClick={() => pick(NATIVE)} data-testid="asset-QMS">
              <span className="token-left"><TokenIcon symbol="QMS" size={30} /><span className="token-meta"><strong className="token-sym">QMS</strong><span className="micro">Native coin</span></span></span>
              <span className="mono token-bal">{view?.balanceWei ? formatUnits(BigInt(view.balanceWei), 6) : "—"}</span>
            </button>
            {held.map((t) => (
              <button type="button" className="token-row asset-row" key={t.address} onClick={() => pick(t.address)} data-testid={"asset-" + t.symbol}>
                <span className="token-left"><TokenIcon symbol={t.symbol} size={30} unverified={isUnverifiedToken(t.address)} /><span className="token-meta"><strong className="token-sym">{t.symbol}</strong><span className="micro">{isUnverifiedToken(t.address) ? "Unverified · " + shortAddress(t.address) + " · " + t.name : t.name}</span></span></span>
                <span className="mono token-bal">{t.balanceRaw === null ? "—" : tokenText(t.balanceRaw, t.decimals)}</span>
              </button>
            ))}
            {!tokens && <span className="micro asset-note">Loading tokens…</span>}
            {tokens && zeroCount > 0 && !held.some((t) => !positive(t.balanceRaw) && t.balanceRaw !== null) && (
              <span className="micro asset-note">{zeroCount === 1 ? "1 token" : zeroCount + " tokens"} with a zero balance {zeroCount === 1 ? "is" : "are"} hidden.</span>
            )}
            {!adding ? (
              <button type="button" className="token-row asset-row accent-link" onClick={() => setAdding(true)} data-testid="asset-add-open">+ Add a token by address</button>
            ) : (
              <div className="stack-sm asset-add">
                <input className="mono sm" value={addAddr} onChange={(e) => setAddAddr(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void addToken(); } }} placeholder="ERC-20 contract address (0x…)" autoComplete="off" spellCheck={false} data-testid="asset-add-address" />
                {addErr && <span className="field-err" data-testid="asset-add-error">{addErr}</span>}
                <Button type="button" variant="soft" busy={addBusy} disabled={!addAddr.trim()} onClick={() => void addToken()} data-testid="asset-add-submit">Add token</Button>
              </div>
            )}
          </div>
        )}
      </div>
      {(tokensFailed || (tokens && tokens.length > 0 && tokens.every((t) => t.balanceRaw === null))) && (
        <p className="err" role="alert" data-testid="tokens-load-error">Couldn't load your tokens. <button type="button" className="link strong" onClick={() => { setTokens(null); setTokensFailed(false); setTokenReload((n) => n + 1); }}>Retry</button></p>
      )}
      <label className="field">
        <span className="field-label">Recipient address</span>
        <input className={addr && !addr.ok ? "mono invalid" : "mono"} value={to} onChange={(e) => setTo(e.target.value)} placeholder="0x…" spellCheck={false} autoComplete="off" data-testid="send-to" />
        {addr && !addr.ok && <span className="field-err" data-testid="to-error">{addr.error}</span>}
        {addr?.ok && <span className="field-ok"><Icon name="check" size={13} />Valid address</span>}
      </label>
      <label className="field">
        <span className="field-label amount-label">Amount</span>
        {selected?.balanceRaw && positive(selected.balanceRaw) && (
          <button type="button" className="link max-btn" onClick={() => setAmount(plainUnits(BigInt(selected.balanceRaw!), selected.decimals))} data-testid="send-max">Use maximum</button>
        )}
        <span className="input-wrap amount-box">
          <input className="amount" value={amount} onChange={(e) => setAmount(e.target.value.replace(",", "."))} placeholder="0.00" inputMode="decimal" autoComplete="off" data-testid="send-amount" />
          <span className="suffix token-pill"><TokenIcon symbol={symbol} size={18} unverified={!!selected && isUnverifiedToken(selected.address)} />{symbol}</span>
        </span>
        {amountError && <span className="field-err">{amountError}</span>}
        {overBalance && !amountError && <span className="field-err" data-testid="over-balance">More than your {symbol} balance</span>}
      </label>
      {error && <p className="err" role="alert" data-testid="send-error">{error}{["FOREIGN_SIGNER", "LEAF_UNVERIFIED"].includes(errorCode) && <> <button type="button" className="link strong" onClick={() => nav({ name: "foreign" })} data-testid="foreign-review">Open security review →</button></>}{errorCode === "LEAF_STATE" && <> <button type="button" className="link strong" onClick={() => nav({ name: "rotation" })} data-testid="recover-review">Open key rotation →</button></>}{errorCode === "PENDING_RECORD_DAMAGED" && <> <button type="button" className="link strong" disabled={recovering} onClick={() => void recoverPending()} data-testid="recover-pending">Recover from chain</button></>}</p>}
      <div className="grow" />
      {busy && waking && <p className="micro" role="status" data-testid="send-waking">Waking up the bundler…</p>}
      <Button type="submit" icon="shieldCheck" busy={busy} disabled={!addr?.ok || !parsed || parsed === 0n || (asset !== NATIVE && !selected)} data-testid="review">Review</Button>
    </form>
  );
}

export function Review({ review, nav, to, amount, token }: { review: ReviewView; nav: Nav; to: string; amount: string; token?: string }) {
  const [ack, setAck] = useState(!review.warnings.newRecipient && !review.warnings.lookalike);
  const funds = fundsNotice(review);
  const tk = review.token;
  const sym = tk ? tk.symbol : "QMS";
  const back = () => nav({ name: "send", to, amount, token });
  const [recovering, setRecovering] = useState(false);
  const recoverPending = async () => {
    setRecovering(true);
    try {
      const r = await api({ type: "recoverPendingLedger" });
      setError(r.held ? "Rebuilt from chain. " + r.held + (r.held === 1 ? " earlier send is" : " earlier sends are") + " still waiting and stay reserved. Review your transaction again." : "Rebuilt from chain. Review your transaction again.");
      setErrorCode("");
    } catch (e) { setError(errorText(e)); setErrorCode(e instanceof ApiError ? e.code : ""); }
    finally { setRecovering(false); }
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState("");
  const now = useNow();
  const secs = Math.max(0, Math.ceil((review.expiresAt - now) / 1000));
  const expired = secs === 0;

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const sent = await api({ type: "send", reviewId: review.reviewId });
      nav({ name: "sent", sent, review });
    } catch (err) {
      setError(errorText(err)); setErrorCode(err instanceof ApiError ? err.code : "");
      setBusy(false);
    }
  };

  return (
    <div className="screen stack">
      <ScreenHead title="Review transaction" onBack={back} />
      <div className="review-amount">
        <div className="review-token-head"><TokenIcon symbol={sym} size={26} unverified={!!tk && isUnverifiedToken(tk.address)} /><span className="eyebrow">You send</span></div>
        <div className="big-amt" data-testid="review-amount">{tk ? formatUnits(BigInt(tk.amountRaw), tk.decimals, tk.decimals) : formatUnits(BigInt(review.valueWei), 18)}<span className="unit">{sym}</span></div>
      </div>
      <div className="card tight">
        <Row k="From" v={review.fromLabel} />
        <div className="row col">
          <span className="row-k">To</span>
          <AddressBlock address={review.to} />
        </div>
        {tk && <Row k="Token contract" v={<span className="mono" style={{ overflowWrap: "anywhere" }}>{isUnverifiedToken(tk.address) ? tk.address : shortHash(tk.address)}</span>} />}
      </div>
      {tk && isUnverifiedToken(tk.address) && (
        <Notice tone="warn" title="Unverified token" icon="alert">
          <span data-testid="unverified-token">This token isn't in the wallet's built-in list. Anyone can create a token with the same name or symbol as another asset. Check the full token contract address before sending.</span>
        </Notice>
      )}
      {review.warnings.lookalike && (
        <Notice tone="danger" title="Look-alike address" icon="alert">
          <span data-testid="lookalike">{LOOKALIKE_WARNING}</span>
        </Notice>
      )}
      {review.warnings.newRecipient && (
        <Notice tone="warn" title="New recipient" icon="alert">
          You haven't sent to this address before. Check every character against a trusted source. Scammers use look-alike addresses.
          <label className="check" data-testid="ack-new">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            <span>I've verified this address</span>
          </label>
        </Notice>
      )}
      {review.warnings.self && <Notice tone="info" title="Sending to yourself">This is the same account you're sending from.</Notice>}
      {review.warnings.contract && <Notice tone="warn" title="Contract address">This recipient is a smart contract. Make sure it can accept {sym}.</Notice>}
      <div className="card tight">
        <Row k="Network fee (max)" v={formatUnits(BigInt(review.feeWei), 8) + " QMS"} mono />
        <Row k="Gas limit" v={Number(review.gasLimit).toLocaleString("en-US")} mono />
        <Row k="Signature" v={"LMS one-time key #" + review.nextLeaf} />
        {(!tk || tk.balanceRaw !== null) && <div className="divider" />}
        {tk
          ? <>{tk.balanceRaw !== null && <Row k={tk.symbol + " balance"} v={formatUnits(BigInt(tk.balanceRaw), tk.decimals, tk.decimals) + " " + tk.symbol} mono />}</>
          : <Row k="Total (max)" v={<strong>{formatUnits(BigInt(review.totalWei), 8) + " QMS"}</strong>} mono />}
      </div>
      {review.deploysAccount && (
        <Notice tone="info" title="First send deploys your account" icon="atom">
          This transaction also creates your smart account on chain, so the fee is higher than usual (about 4M gas). Later sends cost about 0.3M.
        </Notice>
      )}
      {!tk && review.remainingTodayWei !== null && <p className="micro" data-testid="review-limit">Daily limit left today (native QMS only): {formatUnits(BigInt(review.remainingTodayWei), 6)} QMS</p>}
      {funds && !review.tokenProblem && <Notice tone="danger" title={funds.title}><span data-testid="funds-problem">{funds.body}</span></Notice>}
      {review.tokenCapWarning && <Notice tone="warn" title="Token limit unavailable" icon="alert"><span data-testid="token-cap-warning">{review.tokenCapWarning}</span></Notice>}
      {review.tokenProblem && <Notice tone="danger" title="Can't send this token"><span data-testid="token-problem">{review.tokenProblem}</span></Notice>}
      {error && <p className="err" role="alert" data-testid="confirm-error">{error}{["FOREIGN_SIGNER", "LEAF_UNVERIFIED"].includes(errorCode) && <> <button type="button" className="link strong" onClick={() => nav({ name: "foreign" })} data-testid="foreign-review">Open security review →</button></>}{errorCode === "LEAF_STATE" && <> <button type="button" className="link strong" onClick={() => nav({ name: "rotation" })} data-testid="recover-review">Open key rotation →</button></>}{errorCode === "PENDING_RECORD_DAMAGED" && <> <button type="button" className="link strong" disabled={recovering} onClick={() => void recoverPending()} data-testid="recover-pending">Recover from chain</button></>}</p>}
      <div className="btn-row">
        <Button variant="ghost" onClick={back}>Edit</Button>
        <Button icon="key" busy={busy} disabled={!ack || expired || review.insufficient} onClick={confirm} data-testid="confirm-send">
          {expired ? "Review expired" : "Sign & send"}
        </Button>
      </div>
      <p className="micro center-text">{expired ? "Go back and review again." : "This review is valid for " + secs + "s."}</p>
    </div>
  );
}

export function Sent({ sent, review, nav }: { sent: SentView; review: ReviewView; nav: Nav }) {
  const tk = review.token;
  const what = tk ? tokenText(tk.amountRaw, tk.decimals) + " " + tk.symbol : formatUnits(BigInt(review.valueWei), 18) + " QMS";
  return (
    <div className="screen stack sent">
      <div className="success-badge"><Icon name="check" size={34} /></div>
      <h2 className="center-text" data-testid="sent-title">{sent.status === "included" ? "Confirmed on chain" : sent.status === "reverted" ? "Included, but the call failed" : "Waiting for inclusion"}</h2>
      <p className="lead center-text">{what} signed with LMS key #{sent.leaf}.{sent.deployedAccount ? " Your account is now deployed." : ""}</p>
      {sent.status === "reverted" && <Notice tone="danger" title="The transfer did not go through">The UserOp was included and its key is used, but the call reverted. {tk ? "No " + tk.symbol + " moved. You only paid the network fee in QMS." : "No QMS moved except the network fee."}</Notice>}
      {sent.status === "pending" && (sent.warning
        ? <Notice tone="warn" title="Delivery not confirmed">{sent.warning} The signed transaction may still be included. Check its status in Activity before sending again, so you don't pay twice.</Notice>
        : <Notice tone="warn" title="Not included yet">The bundler accepted it but no receipt arrived within 3 minutes. Check Activity later; don't send it again from another device.</Notice>)}
      <div className="card tight">
        {sent.txHash && <Row k="Transaction" v={<a href={txUrl(sent.txHash)} target="_blank" rel="noopener noreferrer" className="mono" data-testid="sent-tx">{shortHash(sent.txHash)} <Icon name="external" size={12} /></a>} />}
        <Row k="UserOp" v={<span className="mono">{shortHash(sent.userOpHash)}</span>} />
        <Row k="Copy hash" v={<CopyButton value={sent.txHash ?? sent.userOpHash} compact />} />
      </div>
      <div className="grow" />
      <Button onClick={() => nav({ name: "activity" })} variant="soft" icon="activity">View activity</Button>
      <Button onClick={() => nav({ name: "home" })}>Done</Button>
    </div>
  );
}
