import { useCallback, useEffect, useState } from "react";
import type { DappRequestView, ReviewView, SentView, WcInfoView } from "../../../shared/messages";
import { CHAIN_ID, txUrl } from "../../../shared/constants";
import { decodeErc20Call, findKnownToken } from "../../../shared/tokens";
import { ACTIVITY_LABELS, classifyCalldata } from "../../../shared/txClassify";
import { formatUnits, shortAddress, shortHash } from "../../../shared/validate";
import { api, ApiError, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { TokenIcon } from "../../components/TokenIcon";
import { AddressBlock, Button, Notice, Row } from "../../components/ui";
import { useNow, useSlowAfter } from "../../hooks";
import { fundsNotice, LOOKALIKE_WARNING } from "../../copy";

const closeWindow = () => window.close();
const DATA_PREVIEW_BYTES = 512;
/** Approve buttons stay disabled this long after the window shows or regains focus, so a click meant for the page behind can't land on them. */
const ARM_DELAY_MS = 600;

function useArmed(): boolean {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const arm = () => { setArmed(false); clearTimeout(t); t = setTimeout(() => setArmed(true), ARM_DELAY_MS); };
    arm();
    window.addEventListener("focus", arm);
    return () => { clearTimeout(t); window.removeEventListener("focus", arm); };
  }, []);
  return armed;
}

const VERIFY: Record<WcInfoView["verify"], { label: string; tone: "ok" | "warn" | "danger" | "info"; text: string }> = {
  verified: { label: "Verified", tone: "ok", text: "WalletConnect Verify confirmed this app runs on the domain shown." },
  unverified: { label: "Unverified", tone: "warn", text: "WalletConnect Verify couldn't check this domain. Make sure you opened the app yourself." },
  mismatch: { label: "Domain mismatch", tone: "danger", text: "The app's domain doesn't match where the request came from. This is a common phishing sign." },
  scam: { label: "Known scam", tone: "danger", text: "This domain is on WalletConnect's scam list. PQ Wallet won't connect it." },
};

export function VerifyBadge({ wc }: { wc: WcInfoView }) {
  const v = VERIFY[wc.verify];
  return <span className={"verify-badge verify-" + v.tone} data-testid="wc-verify" data-status={wc.verify}>{v.label}</span>;
}

export function SiteCard({ req }: { req: DappRequestView }) {
  return (
    <div className="site-pill" data-testid="dapp-site">
      <div className="site-pill-top">
        <span className="eyebrow">{req.source === "walletconnect" ? "WalletConnect" : "Website"}</span>
        {req.walletConnect && <VerifyBadge wc={req.walletConnect} />}
      </div>
      <div className="site-pill-main">
        {req.walletConnect && <strong>{req.walletConnect.name}</strong>}
        <span className="mono dapp-origin" data-testid="dapp-origin">{req.origin}</span>
      </div>
    </div>
  );
}

export function DappApproval({ requestId }: { requestId: string }) {
  const [req, setReq] = useState<DappRequestView | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  useEffect(() => {
    api({ type: "dappGetRequest", requestId }).then((v) => {
      if (v.done && v.kind === "connect") { closeWindow(); return; }
      setReq(v);
    }, (e) => setGone(errorText(e)));
  }, [requestId]);
  if (gone) {
    return (
      <div className="screen stack" data-testid="dapp-gone">
        <Notice tone="warn" title="Request closed">{gone}</Notice>
        <Button onClick={closeWindow}>Close</Button>
      </div>
    );
  }
  if (!req) return <div className="screen stack"><p className="micro center-text">Loading request…</p></div>;
  if (req.kind === "wc-proposal") return <WcProposalApproval req={req} />;
  return req.kind === "connect" ? <ConnectApproval req={req} /> : <TxApproval req={req} />;
}

const reject = async (requestId: string) => {
  await api({ type: "dappReject", requestId }).catch(() => undefined);
  closeWindow();
};

function ConnectApproval({ req }: { req: DappRequestView }) {
  const armed = useArmed();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const approve = async () => {
    setBusy(true); setError(null);
    try { await api({ type: "dappApprove", requestId: req.requestId }); closeWindow(); }
    catch (e) { setError(errorText(e)); setBusy(false); }
  };
  return (
    <div className="approval-layout" data-testid="dapp-connect">
      <div className="approval-body stack-sm">
        <div className="screen-head"><h2>Connect site</h2></div>
        <SiteCard req={req} />
        <div className="card tight">
          <Row k="Account" v={req.account?.label ?? "…"} />
          {req.account && <Row k="Address" v={shortAddress(req.account.address)} mono />}
          <Row k="Network" v="QMS Testnet 2" />
        </div>
        <Notice tone="info" title="Permissions" icon="shield">
          View your address and request transaction approvals. Nothing is sent without your confirmation. Message signing stays off.
        </Notice>
        {error && <p className="err" role="alert" data-testid="dapp-error">{error}</p>}
      </div>
      <div className="sticky-actions">
        <div className="btn-row">
          <Button variant="ghost" onClick={() => void reject(req.requestId)} data-testid="dapp-reject">Reject</Button>
          <Button icon="check" busy={busy} disabled={!armed} onClick={approve} data-testid="dapp-approve">Connect</Button>
        </div>
      </div>
    </div>
  );
}

function TxApproval({ req }: { req: DappRequestView }) {
  const tx = req.tx!;
  const [review, setReview] = useState<ReviewView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<SentView | null>(null);
  const [ack, setAck] = useState(false);
  const [mismatchAck, setMismatchAck] = useState(false);
  const armed = useArmed();
  const now = useNow();
  const wc = req.walletConnect;

  const load = useCallback(async () => {
    setLoading(true); setError(null); setCode("");
    try { setReview(await api({ type: "dappReviewTx", requestId: req.requestId })); setAck(false); }
    catch (e) { setReview(null); setError(errorText(e)); setCode(e instanceof ApiError ? e.code : ""); }
    finally { setLoading(false); }
  }, [req.requestId]);
  useEffect(() => { void load(); }, [load]);
  const waking = useSlowAfter(loading);

  const confirm = async () => {
    if (!review) return;
    setBusy(true); setError(null);
    try { setSent(await api({ type: "dappSendTx", requestId: req.requestId, reviewId: review.reviewId, ...(wc?.verify === "mismatch" ? { acceptMismatch: true as const } : {}) })); }
    catch (e) {
      if (!(e instanceof ApiError && e.reviewKept)) setReview(null);
      setError(errorText(e)); setCode(e instanceof ApiError ? e.code : "");
    }
    finally { setBusy(false); }
  };

  if (sent) {
    return (
      <div className="approval-layout" data-testid="dapp-sent">
        <div className="approval-body stack">
          <div className="success-badge"><Icon name="check" size={32} /></div>
          <h2 className="center-text">{sent.status === "included" ? "Confirmed on chain" : sent.status === "reverted" ? "Included, but failed" : "Waiting for inclusion"}</h2>
          <p className="lead center-text">Signed with LMS key #{sent.leaf}.</p>
          {sent.status === "pending" && <Notice tone="warn" title="Not confirmed yet">{sent.warning ?? "Check Activity before trying again."}</Notice>}
          <div className="card tight">
            {sent.txHash && <Row k="Transaction" v={<a href={txUrl(sent.txHash)} target="_blank" rel="noopener noreferrer" className="mono">{shortHash(sent.txHash)} <Icon name="external" size={12} /></a>} />}
            <Row k="UserOp" v={<span className="mono">{shortHash(sent.userOpHash)}</span>} />
          </div>
        </div>
        <div className="sticky-actions">
          <Button className="w100" onClick={closeWindow} data-testid="dapp-done">Done</Button>
        </div>
      </div>
    );
  }

  const isCall = tx.dataBytes > 0;
  const needsAck = !!review && (isCall || review.warnings.newRecipient || review.warnings.lookalike || review.warnings.self);
  const secs = review ? Math.max(0, Math.ceil((review.expiresAt - now) / 1000)) : 0;
  const expired = !!review && secs === 0;
  const funds = review ? fundsNotice(review) : null;
  const preview = tx.data.slice(0, 2 + DATA_PREVIEW_BYTES * 2);
  const erc20 = isCall ? decodeErc20Call(tx.data) : null;
  const knownToken = erc20 ? findKnownToken(tx.to) : null;
  const classified = classifyCalldata({ to: tx.to, valueWei: BigInt(tx.valueWei), data: tx.data });
  const actionTitle = classified.method && classified.kind !== "contract" ? classified.method : ACTIVITY_LABELS[classified.kind];
  const nativeExact = formatUnits(BigInt(tx.valueWei), 18);
  const tokenAmt = erc20 && knownToken ? (erc20.unlimited ? "Unlimited" : formatUnits(erc20.amount, knownToken.decimals, knownToken.decimals)) : null;

  return (
    <div className="approval-layout" data-testid="dapp-tx">
      <div className="approval-body stack-sm">
        <SiteCard req={req} />

        <div className="review-amount compact">
          {erc20 && knownToken && BigInt(tx.valueWei) === 0n ? (
            <>
              <div className="review-token-head"><TokenIcon symbol={knownToken.symbol} size={24} /><span className="eyebrow">{erc20.kind === "approve" ? "Approve spending" : "Transfer"}</span></div>
              <div className="big-amt" data-testid="dapp-tx-value">{tokenAmt}<span className="unit">{knownToken.symbol}</span></div>
              <span className="micro" data-testid="dapp-tx-native">{nativeExact} QMS native value</span>
            </>
          ) : (
            <>
              <div className="review-token-head"><TokenIcon symbol={knownToken ? knownToken.symbol : "QMS"} size={24} /><span className="eyebrow">{isCall ? actionTitle : "Send"}</span></div>
              <div className="big-amt" data-testid="dapp-tx-value">{nativeExact}<span className="unit">QMS</span></div>
              {erc20 && knownToken && <span className="micro" data-testid="dapp-tx-token">{erc20.kind === "approve" ? "Approves " : "Transfers "}{tokenAmt} {knownToken.symbol}</span>}
            </>
          )}
        </div>

        <div className="card tight">
          <div className="row col"><span className="row-k">{knownToken ? knownToken.symbol + " contract" : "To"}</span><span data-testid="dapp-tx-to"><AddressBlock address={tx.to} /></span></div>
          {erc20 && <div className="row col"><span className="row-k">{erc20.kind === "approve" ? "Spender" : "Recipient"}</span><span data-testid="dapp-tx-spender"><AddressBlock address={erc20.target} /></span></div>}
          {review && (
            <>
              <Row k="Max fee" v={formatUnits(BigInt(review.feeWei), 8) + " QMS"} mono />
              <Row k="Max total" v={<strong>{formatUnits(BigInt(review.totalWei), 8)} QMS</strong>} mono />
            </>
          )}
          <details className="compact-details">
            <summary>Details {review ? `· LMS #${review.nextLeaf}` : ""}{isCall ? ` · ${tx.selector}` : ""}</summary>
            <div className="details-body stack-sm">
              <Row k="From" v={req.account?.label ?? "…"} />
              <div className="micro mono break">{tx.to}</div>
              {isCall && (
                <>
                  <span className="micro" data-testid="dapp-calldata">
                    {erc20 && knownToken
                      ? (erc20.kind === "approve"
                        ? "Lets " + shortAddress(erc20.target) + " spend up to " + tokenAmt + " " + knownToken.symbol + " (" + tx.selector + ")."
                        : "Sends " + tokenAmt + " " + knownToken.symbol + " to " + shortAddress(erc20.target) + " (" + tx.selector + ").")
                      : "Contract call (" + tx.selector + "), " + tx.dataBytes + " bytes."}
                  </span>
                  <code className="mono dapp-data">{preview}{preview.length < tx.data.length ? "…" : ""}</code>
                </>
              )}
            </div>
          </details>
        </div>

        {/* Critical security warnings stay prominent */}
        {erc20?.unlimited && (
          <Notice tone="danger" title="Unlimited token approval" icon="alert">
            Lets {shortAddress(erc20.target)} spend all of your {knownToken?.symbol ?? "token"} balance. Approve only if you trust this contract.
          </Notice>
        )}
        {review?.warnings.lookalike && <Notice tone="danger" title="Look-alike address" icon="alert">{LOOKALIKE_WARNING}</Notice>}
        {wc && wc.verify !== "verified" && <Notice tone={VERIFY[wc.verify].tone} title={VERIFY[wc.verify].label} icon="alert"><span data-testid="wc-verify-text">{VERIFY[wc.verify].text}</span></Notice>}
        {review?.warnings.self && <Notice tone="warn" title="Sending to yourself" icon="alert"><span data-testid="dapp-self">Sends to your own account; still uses 1 LMS key and pays gas.</span></Notice>}
        {review?.warnings.newRecipient && !isCall && <Notice tone="warn" title="New recipient" icon="alert">First time sending to this address. Double-check it.</Notice>}
        {funds && <Notice tone="danger" title={funds.title}><span data-testid="funds-problem">{funds.body}</span></Notice>}
        {loading && <p className="micro" data-testid="dapp-checking">{waking ? "Waking up the bundler…" : "Estimating fee…"}</p>}
        {error && <p className="err" role="alert" data-testid="dapp-error" data-code={code}>{error}</p>}
      </div>

      <div className="sticky-actions stack-sm">
        {needsAck && (
          <label className="check compact" data-testid="dapp-ack">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            <span>{isCall ? "I trust this site and want to run this contract call" : "I've checked this address"}</span>
          </label>
        )}
        {wc?.verify === "mismatch" && (
          <label className="check compact" data-testid="wc-mismatch-ack">
            <input type="checkbox" checked={mismatchAck} onChange={(e) => setMismatchAck(e.target.checked)} />
            <span>I opened this app myself and trust it despite the warning</span>
          </label>
        )}
        <div className="btn-row">
          <Button variant="ghost" onClick={() => void reject(req.requestId)} data-testid="dapp-reject">Reject</Button>
          {review && !expired
            ? <Button icon="key" busy={busy} disabled={!armed || (needsAck && !ack) || (wc?.verify === "mismatch" && !mismatchAck) || wc?.verify === "scam" || review.insufficient} onClick={confirm} data-testid="dapp-send">Sign & send</Button>
            : <Button variant="soft" icon="refresh" busy={loading} onClick={() => void load()} data-testid="dapp-retry">Check again</Button>}
        </div>
        {review && <p className="micro center-text">{expired ? "Quote expired. Check again." : `Quote valid for ${secs}s`}</p>}
      </div>
    </div>
  );
}

function WcProposalApproval({ req }: { req: DappRequestView }) {
  const wc = req.walletConnect!;
  const armed = useArmed();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ack, setAck] = useState(false);
  const v = VERIFY[wc.verify];
  const blocked = wc.verify === "scam";
  const asksSigning = wc.methods.filter((m) => m !== "eth_sendTransaction");
  const otherChains = wc.chains.filter((c) => c !== "eip155:" + CHAIN_ID);
  const approve = async () => {
    setBusy(true); setError(null);
    try { await api({ type: "dappApprove", requestId: req.requestId, ...(wc.verify === "mismatch" ? { acceptMismatch: true as const } : {}) }); closeWindow(); }
    catch (e) { setError(errorText(e)); setBusy(false); }
  };
  return (
    <div className="approval-layout" data-testid="wc-proposal">
      <div className="approval-body stack-sm">
        <div className="screen-head"><h2>Connect app</h2></div>
        <SiteCard req={req} />
        <Notice tone={v.tone} title={v.label} icon={v.tone === "ok" ? "shieldCheck" : "alert"}><span data-testid="wc-verify-text">{v.text}</span></Notice>
        <div className="card tight">
          <Row k="Account" v={req.account?.label ?? "…"} />
          <Row k="Network" v="QMS Testnet 2" />
          <Row k="Allowed" v="Transaction requests (each requires approval)" />
          {otherChains.length > 0 && <Row k="Not granted" v={otherChains.length + " other network" + (otherChains.length === 1 ? "" : "s")} />}
          {asksSigning.length > 0 && <Row k="Not granted" v={<span className="mono" data-testid="wc-denied">{asksSigning.slice(0, 4).join(", ")}</span>} />}
        </div>
        <p className="micro">Message signing is never granted to protect your one-time post-quantum keys.</p>
        {error && <p className="err" role="alert" data-testid="dapp-error">{error}</p>}
      </div>
      <div className="sticky-actions stack-sm">
        {wc.verify === "mismatch" && (
          <label className="check compact" data-testid="wc-mismatch-ack">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            <span>I opened this app myself and trust it despite the warning</span>
          </label>
        )}
        <div className="btn-row">
          <Button variant="ghost" onClick={() => void reject(req.requestId)} data-testid="dapp-reject">Reject</Button>
          <Button icon="check" busy={busy} disabled={!armed || blocked || (wc.verify === "mismatch" && !ack)} onClick={approve} data-testid="dapp-approve">Connect</Button>
        </div>
      </div>
    </div>
  );
}
