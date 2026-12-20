import { useMemo, useState, type FormEvent } from "react";
import type { AccountView, ReviewView, SentView, StateView } from "../../../shared/messages";
import { txUrl } from "../../../shared/constants";
import { formatUnits, parseAmount, shortHash, validateAddress } from "../../../shared/validate";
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

export function SendForm({ view, state, nav, initialTo = "", initialAmount = "" }: { view: AccountView | null; state: StateView; nav: Nav; initialTo?: string; initialAmount?: string }) {
  const [to, setTo] = useState(initialTo);
  const [amount, setAmount] = useState(initialAmount);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState("");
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
  const addr = useMemo(() => (to.trim() ? validateAddress(to) : null), [to]);
  const wei = useMemo(() => (amount.trim() ? parseAmount(amount) : null), [amount]);
  const amountError = amount.trim() && (wei === null || wei === 0n) ? "Enter a positive amount with up to 18 decimals" : null;
  const waking = useSlowAfter(busy);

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
    if (!addr?.ok || !wei) return;
    setBusy(true);
    setError(null);
    try {
      const review = await api({ type: "reviewSend", to: addr.address, amount: amount.trim() });
      nav({ name: "review", review, to: addr.address, amount: amount.trim() });
    } catch (err) {
      setError(errorText(err)); setErrorCode(err instanceof ApiError ? err.code : "");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="screen stack" onSubmit={submit}>
      <ScreenHead title="Send QMS" onBack={() => nav({ name: "home" })} />
      <div className="from-card">
        <TokenIcon symbol="QMS" size={36} />
        <div className="from-meta">
          <strong>{view?.label ?? "…"}</strong>
          <span className="muted mono">{view?.balanceWei ? `${formatUnits(BigInt(view.balanceWei), 6)} QMS available` : "QMS Testnet 2"}</span>
        </div>
      </div>
      <label className="field">
        <span className="field-label">Recipient address</span>
        <input className={addr && !addr.ok ? "mono invalid" : "mono"} value={to} onChange={(e) => setTo(e.target.value)} placeholder="0x…" spellCheck={false} autoComplete="off" data-testid="send-to" />
        {addr && !addr.ok && <span className="field-err" data-testid="to-error">{addr.error}</span>}
        {addr?.ok && <span className="field-ok"><Icon name="check" size={13} />Valid address</span>}
      </label>
      <label className="field">
        <span className="field-label">Amount</span>
        <span className="input-wrap amount-box">
          <input className="amount" value={amount} onChange={(e) => setAmount(e.target.value.replace(",", "."))} placeholder="0.00" inputMode="decimal" autoComplete="off" data-testid="send-amount" />
          <span className="suffix token-pill"><TokenIcon symbol="QMS" size={18} />QMS</span>
        </span>
        {amountError && <span className="field-err">{amountError}</span>}
      </label>
      {error && <p className="err" role="alert" data-testid="send-error">{error}{["FOREIGN_SIGNER", "LEAF_UNVERIFIED"].includes(errorCode) && <> <button type="button" className="link strong" onClick={() => nav({ name: "foreign" })} data-testid="foreign-review">Open security review →</button></>}{errorCode === "LEAF_STATE" && <> <button type="button" className="link strong" onClick={() => nav({ name: "rotation" })} data-testid="recover-review">Open key rotation →</button></>}{errorCode === "PENDING_RECORD_DAMAGED" && <> <button type="button" className="link strong" disabled={recovering} onClick={() => void recoverPending()} data-testid="recover-pending">Recover from chain</button></>}</p>}
      <div className="grow" />
      {busy && waking && <p className="micro" role="status" data-testid="send-waking">Waking up the bundler…</p>}
      <Button type="submit" icon="shieldCheck" busy={busy} disabled={!addr?.ok || !wei} data-testid="review">Review</Button>
    </form>
  );
}

export function Review({ review, nav, to, amount }: { review: ReviewView; nav: Nav; to: string; amount: string }) {
  const [ack, setAck] = useState(!review.warnings.newRecipient && !review.warnings.lookalike);
  const funds = fundsNotice(review);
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
      <ScreenHead title="Review transaction" onBack={() => nav({ name: "send", to, amount })} />
      <div className="review-amount">
        <div className="review-token-head"><TokenIcon symbol="QMS" size={26} /><span className="eyebrow">You send</span></div>
        <div className="big-amt" data-testid="review-amount">{formatUnits(BigInt(review.valueWei), 18)}<span className="unit">QMS</span></div>
      </div>
      <div className="card tight">
        <Row k="From" v={review.fromLabel} />
        <div className="row col">
          <span className="row-k">To</span>
          <AddressBlock address={review.to} />
        </div>
      </div>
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
      {review.warnings.contract && <Notice tone="warn" title="Contract address">This recipient is a smart contract. Make sure it can accept QMS.</Notice>}
      <div className="card tight">
        <Row k="Network fee (max)" v={`${formatUnits(BigInt(review.feeWei), 8)} QMS`} mono />
        <Row k="Gas limit" v={Number(review.gasLimit).toLocaleString("en-US")} mono />
        <Row k="Signature" v={`LMS one-time key #${review.nextLeaf}`} />
        <div className="divider" />
        <Row k="Total (max)" v={<strong>{formatUnits(BigInt(review.totalWei), 8)} QMS</strong>} mono />
      </div>
      {review.deploysAccount && (
        <Notice tone="info" title="First send deploys your account" icon="atom">
          This transaction also creates your smart account on chain, so the fee is higher than usual (about 4M gas). Later sends cost about 0.3M.
        </Notice>
      )}
      {review.remainingTodayWei !== null && <p className="micro" data-testid="review-limit">Daily limit left today (native QMS only): {formatUnits(BigInt(review.remainingTodayWei), 6)} QMS</p>}
      {funds && <Notice tone="danger" title={funds.title}><span data-testid="funds-problem">{funds.body}</span></Notice>}
      {error && <p className="err" role="alert" data-testid="confirm-error">{error}{["FOREIGN_SIGNER", "LEAF_UNVERIFIED"].includes(errorCode) && <> <button type="button" className="link strong" onClick={() => nav({ name: "foreign" })} data-testid="foreign-review">Open security review →</button></>}{errorCode === "LEAF_STATE" && <> <button type="button" className="link strong" onClick={() => nav({ name: "rotation" })} data-testid="recover-review">Open key rotation →</button></>}{errorCode === "PENDING_RECORD_DAMAGED" && <> <button type="button" className="link strong" disabled={recovering} onClick={() => void recoverPending()} data-testid="recover-pending">Recover from chain</button></>}</p>}
      <div className="btn-row">
        <Button variant="ghost" onClick={() => nav({ name: "send", to, amount })}>Edit</Button>
        <Button icon="key" busy={busy} disabled={!ack || expired || review.insufficient} onClick={confirm} data-testid="confirm-send">
          {expired ? "Review expired" : "Sign & send"}
        </Button>
      </div>
      <p className="micro center-text">{expired ? "Go back and review again." : `This review is valid for ${secs}s.`}</p>
    </div>
  );
}

export function Sent({ sent, review, nav }: { sent: SentView; review: ReviewView; nav: Nav }) {
  return (
    <div className="screen stack sent">
      <div className="success-badge"><Icon name="check" size={34} /></div>
      <h2 className="center-text" data-testid="sent-title">{sent.status === "included" ? "Confirmed on chain" : sent.status === "reverted" ? "Included, but the call failed" : "Waiting for inclusion"}</h2>
      <p className="lead center-text">{formatUnits(BigInt(review.valueWei), 18)} QMS signed with LMS key #{sent.leaf}.{sent.deployedAccount ? " Your account is now deployed." : ""}</p>
      {sent.status === "reverted" && <Notice tone="danger" title="The transfer did not go through">The UserOp was included and its key is used, but the call reverted. No QMS moved except the network fee.</Notice>}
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
