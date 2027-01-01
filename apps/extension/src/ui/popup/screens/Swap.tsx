import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { AccountView, StateView, SwapQuoteView, SwapReviewView, SwapSentView, TokenBalanceView } from "../../../shared/messages";
import { DEFAULT_SLIPPAGE_BPS, PRICE_IMPACT_HIGH_BPS, PRICE_IMPACT_WARN_BPS, SWAP_SLIPPAGE_PRESETS_BPS, SWAP_TOKENS, impactLabel, type SlippageBps } from "../../../shared/swap";
import { parseTokenAmount } from "../../../shared/tokens";
import { txUrl } from "../../../shared/constants";
import { formatCompactUnits, formatUnits, shortHash } from "../../../shared/validate";
import { api, ApiError, errorText } from "../../api";
import { useNow } from "../../hooks";
import { Icon } from "../../components/Icon";
import { TokenIcon } from "../../components/TokenIcon";
import { Button, CopyButton, Notice, Row } from "../../components/ui";
import type { Nav } from "../PopupApp";

function ScreenHead({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div className="screen-head">
      <button type="button" className="icon-btn" onClick={onBack} aria-label="Back"><Icon name="back" /></button>
      <h2>{title}</h2>
    </div>
  );
}

function slippageLabel(bps: number): string {
  return (bps / 100).toFixed(bps % 100 === 0 ? 0 : 1) + "%";
}

export function SwapForm({
  view,
  state,
  nav,
  initialTokenIn,
  initialTokenOut,
  initialAmount,
  initialSlippageBps,
}: {
  view: AccountView | null;
  state: StateView;
  nav: Nav;
  initialTokenIn?: string;
  initialTokenOut?: string;
  initialAmount?: string;
  initialSlippageBps?: SlippageBps;
}) {
  const [tokenIn, setTokenIn] = useState(initialTokenIn ?? SWAP_TOKENS[0]!.address);
  const [tokenOut, setTokenOut] = useState(initialTokenOut ?? SWAP_TOKENS[1]!.address);
  const [amount, setAmount] = useState(initialAmount ?? "");
  const [slippageBps, setSlippageBps] = useState<SlippageBps>(initialSlippageBps ?? DEFAULT_SLIPPAGE_BPS);
  const accountKey = state.activeAccountId ?? view?.id ?? "";
  const [balanceState, setBalanceState] = useState<{ account: string; values: Record<string, string | null>; loading: boolean; error: string | null }>({ account: accountKey, values: {}, loading: true, error: null });
  const [balanceReload, setBalanceReload] = useState(0);
  const [quote, setQuote] = useState<SwapQuoteView | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const quoteReqRef = useRef(0);

  const inInfo = useMemo(() => SWAP_TOKENS.find((t) => t.address.toLowerCase() === tokenIn.toLowerCase()) ?? SWAP_TOKENS[0]!, [tokenIn]);
  const outInfo = useMemo(() => SWAP_TOKENS.find((t) => t.address.toLowerCase() === tokenOut.toLowerCase()) ?? SWAP_TOKENS[1]!, [tokenOut]);

  useEffect(() => {
    let alive = true;
    setBalanceState({ account: accountKey, values: {}, loading: true, error: null });
    const fail = (message: string) => { if (alive) setBalanceState({ account: accountKey, values: {}, loading: false, error: message }); };
    api({ type: "listTokenBalances" }).then((list: TokenBalanceView[]) => {
      if (!alive) return;
      const map: Record<string, string | null> = {};
      for (const t of list) {
        if (t.accountId !== undefined && accountKey && t.accountId !== accountKey) {
          fail("The active account changed. Reload the balances.");
          return;
        }
        map[t.address.toLowerCase()] = t.balanceRaw;
      }
      const missing = SWAP_TOKENS.some((t) => (map[t.address.toLowerCase()] ?? null) === null);
      setBalanceState({ account: accountKey, values: map, loading: false, error: missing ? "Couldn't load all token balances from the network." : null });
    }, (err) => fail(errorText(err)));
    return () => { alive = false; };
  }, [accountKey, balanceReload]);
  const balances: Record<string, string | null> = balanceState.account === accountKey ? balanceState.values : {};
  const balanceError = balanceState.account === accountKey ? balanceState.error : null;
  const balancesLoading = balanceState.account !== accountKey || balanceState.loading;

  const inBalRaw = balances[inInfo.address.toLowerCase()] ?? null;
  const outBalRaw = balances[outInfo.address.toLowerCase()] ?? null;
  const parsedAmount = useMemo(() => parseTokenAmount(amount.trim(), inInfo.decimals), [amount, inInfo.decimals]);
  const sameToken = inInfo.address.toLowerCase() === outInfo.address.toLowerCase();
  const insufficientIn = parsedAmount !== null && parsedAmount > 0n && inBalRaw !== null && BigInt(inBalRaw) < parsedAmount;

  // Debounced live quote from QWAP router getAmountsOut
  useEffect(() => {
    const reqId = ++quoteReqRef.current;
    setQuote(null);
    setQuoteErr(null);
    if (sameToken || !amount.trim() || parsedAmount === null || parsedAmount <= 0n) {
      setQuote(null);
      setQuoting(false);
      return;
    }
    setQuoting(true);
    const timer = setTimeout(() => {
      api({ type: "getSwapQuote", tokenIn: inInfo.address, tokenOut: outInfo.address, amount: amount.trim(), slippageBps }).then(
        (q) => {
          if (reqId !== quoteReqRef.current) return;
          setQuote(q);
          setQuoteErr(null);
        },
        (err) => {
          if (reqId !== quoteReqRef.current) return;
          setQuote(null);
          setQuoteErr(errorText(err));
        },
      ).finally(() => {
        if (reqId === quoteReqRef.current) setQuoting(false);
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [inInfo.address, outInfo.address, amount, parsedAmount, slippageBps, sameToken, accountKey]);

  const pickIn = (addr: string) => {
    if (addr.toLowerCase() === outInfo.address.toLowerCase()) {
      setTokenOut(inInfo.address);
    }
    setTokenIn(addr);
    setAmount("");
    setQuote(null);
    setError(null);
  };

  const pickOut = (addr: string) => {
    if (addr.toLowerCase() === inInfo.address.toLowerCase()) {
      setTokenIn(outInfo.address);
      setAmount("");
    }
    setTokenOut(addr);
    setQuote(null);
    setError(null);
  };

  const flip = () => {
    setTokenIn(outInfo.address);
    setTokenOut(inInfo.address);
    setAmount("");
    setQuote(null);
    setError(null);
  };

  const fillMax = useCallback(() => {
    if (!inBalRaw) return;
    setAmount(formatUnits(BigInt(inBalRaw), inInfo.decimals, inInfo.decimals).replace(/,/g, ""));
    setError(null);
  }, [inBalRaw, inInfo.decimals]);

  const canReview =
    state.backupDone &&
    !sameToken &&
    parsedAmount !== null &&
    parsedAmount > 0n &&
    !insufficientIn &&
    !quoting &&
    !!quote &&
    !quote.noLiquidity &&
    !quote.problem;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canReview || busy) return;
    setBusy(true);
    setError(null);
    try {
      const review = await api({
        type: "reviewSwap",
        tokenIn: inInfo.address,
        tokenOut: outInfo.address,
        amount: amount.trim(),
        slippageBps,
      });
      nav({
        name: "swapReview",
        review,
        tokenIn: inInfo.address,
        tokenOut: outInfo.address,
        amount: amount.trim(),
        slippageBps,
      });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="screen stack" onSubmit={submit} data-testid="swap-screen">
      <ScreenHead title="Swap" onBack={() => nav({ name: "home" })} />
      {!state.backupDone && (
        <Notice tone="warn" title="Backup required" icon="shield" action={<button type="button" className="link strong" onClick={() => nav({ name: "backup" })}>Back up now →</button>}>
          Back up your wallet before your first swap.
        </Notice>
      )}

      {balancesLoading && <p className="micro" data-testid="swap-balances-loading">Loading token balances…</p>}
      {balanceError && (
        <div className="inline-retry" role="alert" data-testid="swap-balances-error">
          <span className="micro">{balanceError}</span>
          <button type="button" className="link accent-link" onClick={() => setBalanceReload((n) => n + 1)} data-testid="swap-balances-retry">Retry</button>
        </div>
      )}

      <div className="card tight stack-sm swap-box">
        <div className="row">
          <span className="eyebrow">You pay</span>
          <span className="micro mono" data-testid="swap-in-bal">
            Balance: {inBalRaw === null ? "—" : formatCompactUnits(BigInt(inBalRaw), Math.min(6, inInfo.decimals), inInfo.decimals)} {inInfo.symbol}
          </span>
        </div>
        <div className="swap-input-row">
          <div className="swap-picker">
            <TokenIcon symbol={inInfo.symbol} size={24} />
            <select
              aria-label="From token"
              value={inInfo.address}
              onChange={(e) => pickIn(e.target.value)}
              data-testid="swap-from-select"
            >
              {SWAP_TOKENS.map((t) => {
                const b = balances[t.address.toLowerCase()];
                const bStr = b === undefined || b === null ? "" : " (" + formatCompactUnits(BigInt(b), Math.min(4, t.decimals), t.decimals) + ")";
                return <option key={t.address} value={t.address}>{t.symbol}{bStr}</option>;
              })}
            </select>
          </div>
          <div className="swap-amt-wrap">
            <input
              className="mono swap-amt-input"
              value={amount}
              onChange={(e) => { setAmount(e.target.value.replace(",", ".")); setError(null); }}
              placeholder="0.0"
              inputMode="decimal"
              autoComplete="off"
              data-testid="swap-amount"
            />
            {inBalRaw !== null && BigInt(inBalRaw) > 0n && (
              <button type="button" className="max-btn" onClick={fillMax} data-testid="swap-max">Max</button>
            )}
          </div>
        </div>
        {insufficientIn && (
          <span className="field-err" data-testid="swap-insufficient">Not enough {inInfo.symbol} in this account.</span>
        )}
      </div>

      <div className="swap-flip-row">
        <button type="button" className="swap-flip-btn" onClick={flip} aria-label="Flip tokens" title="Flip tokens" data-testid="swap-flip">
          <Icon name="swap" size={16} />
        </button>
      </div>

      <div className="card tight stack-sm swap-box">
        <div className="row">
          <span className="eyebrow">You receive (estimated)</span>
          <span className="micro mono" data-testid="swap-out-bal">
            Balance: {outBalRaw === null ? "—" : formatCompactUnits(BigInt(outBalRaw), Math.min(6, outInfo.decimals), outInfo.decimals)} {outInfo.symbol}
          </span>
        </div>
        <div className="swap-input-row">
          <div className="swap-picker">
            <TokenIcon symbol={outInfo.symbol} size={24} />
            <select
              aria-label="To token"
              value={outInfo.address}
              onChange={(e) => pickOut(e.target.value)}
              data-testid="swap-to-select"
            >
              {SWAP_TOKENS.map((t) => {
                const b = balances[t.address.toLowerCase()];
                const bStr = b === undefined || b === null ? "" : " (" + formatCompactUnits(BigInt(b), Math.min(4, t.decimals), t.decimals) + ")";
                return <option key={t.address} value={t.address}>{t.symbol}{bStr}</option>;
              })}
            </select>
          </div>
          <div className="mono swap-out-val" data-testid="swap-quote-out">
            {quoting ? "Quoting…" : quote?.tokenOut.amountOutRaw ? formatUnits(BigInt(quote.tokenOut.amountOutRaw), outInfo.decimals, outInfo.decimals) : "—"}
          </div>
        </div>
      </div>

      <div className="card tight stack-sm">
        <div className="row">
          <span className="row-k">Max slippage</span>
          <div className="slippage-pills" role="group" aria-label="Slippage tolerance">
            {SWAP_SLIPPAGE_PRESETS_BPS.map((bps) => (
              <button
                key={bps}
                type="button"
                className={slippageBps === bps ? "slip-pill on" : "slip-pill"}
                onClick={() => setSlippageBps(bps)}
                data-testid={"slippage-" + bps}
              >
                {slippageLabel(bps)}
              </button>
            ))}
          </div>
        </div>
        {quote && !quote.noLiquidity && quote.tokenOut.minOutRaw && (
          <>
            <Row k="Minimum received" v={formatUnits(BigInt(quote.tokenOut.minOutRaw), outInfo.decimals, outInfo.decimals) + " " + outInfo.symbol} mono />
            <Row k="Rate" v={quote.rate} mono />
            <Row k="Route" v={<span data-testid="swap-route">{quote.routeSymbols.join(" → ")} ({quote.routeKind === "direct" ? "Direct" : "via WQMS"})</span>} />
            <Row k="Price impact" v={<span data-testid="swap-quote-impact" className={quote.priceImpactBps !== null && quote.priceImpactBps >= PRICE_IMPACT_WARN_BPS ? "warn-text" : ""}>{quote.priceImpactBps === null ? "Unknown" : impactLabel(quote.priceImpactBps)}</span>} mono />
            {quote.needsApproval && (
              <span className="micro">Includes a one-time exact {inInfo.symbol} approval for QWAP Router (2 steps).</span>
            )}
          </>
        )}
      </div>

      {quote?.noLiquidity && (
        <Notice tone="warn" title="No liquidity available" icon="alert">
          <span data-testid="swap-no-liquidity">{quote.problem ?? "No liquidity or route available for this pair."}</span>
        </Notice>
      )}
      {quote && quote.priceImpactBps !== null && quote.priceImpactBps >= PRICE_IMPACT_WARN_BPS && (
        <Notice tone={quote.priceImpactBps >= PRICE_IMPACT_HIGH_BPS ? "danger" : "warn"} title="High price impact" icon="alert">
          <span data-testid="swap-quote-impact-warn">This trade moves the pool price by about {impactLabel(quote.priceImpactBps)}. You would get much less than the current rate. A smaller amount gets a better rate.</span>
        </Notice>
      )}
      {quoteErr && <p className="err" role="alert" data-testid="swap-quote-err">{quoteErr}</p>}
      {error && <p className="err" role="alert" data-testid="swap-error">{error}</p>}

      <p className="micro">Swaps run on QWAP DEX (QMS Testnet 2) between built-in ERC-20 tokens. Native QMS isn&apos;t supported directly here.</p>

      <div className="grow" />
      <Button type="submit" busy={busy} disabled={!canReview} data-testid="swap-review-btn">
        Review swap
      </Button>
    </form>
  );
}

export function SwapReview({
  review,
  nav,
  tokenIn,
  tokenOut,
  amount,
  slippageBps,
}: {
  review: SwapReviewView;
  nav: Nav;
  tokenIn: string;
  tokenOut: string;
  amount: string;
  slippageBps: SlippageBps;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState("");
  const [impactAck, setImpactAck] = useState(false);
  const now = useNow();
  const secs = Math.max(0, Math.ceil((review.expiresAt - now) / 1000));
  const expired = secs === 0;
  const impact = review.priceImpactBps;
  const highImpact = impact !== null && impact >= PRICE_IMPACT_HIGH_BPS;

  const back = () => nav({ name: "swap", tokenIn, tokenOut, amount, slippageBps });

  const confirm = async () => {
    setBusy(true);
    setError(null);
    setErrorCode("");
    try {
      const sent = await api({ type: "executeSwap", swapReviewId: review.swapReviewId });
      nav({ name: "swapSent", sent, review });
    } catch (err) {
      setError(errorText(err));
      setErrorCode(err instanceof ApiError ? err.code : "");
      setBusy(false);
    }
  };

  return (
    <div className="screen stack" data-testid="swap-review-screen">
      <ScreenHead title="Review swap" onBack={back} />
      <div className="review-amount">
        <div className="review-token-head">
          <TokenIcon symbol={review.tokenIn.symbol} size={24} />
          <span className="eyebrow">You pay</span>
        </div>
        <div className="big-amt" data-testid="swap-review-in">
          {formatUnits(BigInt(review.tokenIn.amountRaw), review.tokenIn.decimals, review.tokenIn.decimals)}{" "}
          <span className="unit">{review.tokenIn.symbol}</span>
        </div>
      </div>

      <div className="card tight">
        <Row k="Estimated receive" v={formatUnits(BigInt(review.tokenOut.amountOutRaw), review.tokenOut.decimals, review.tokenOut.decimals) + " " + review.tokenOut.symbol} mono />
        <Row k={"Minimum received (" + slippageLabel(review.slippageBps) + ")"} v={<strong data-testid="swap-review-minout">{formatUnits(BigInt(review.tokenOut.minOutRaw), review.tokenOut.decimals, review.tokenOut.decimals)} {review.tokenOut.symbol}</strong>} mono />
        <Row k="Rate" v={review.rate} mono />
        <Row k="Route" v={review.routeSymbols.join(" → ") + (review.routeKind === "direct" ? " (Direct)" : " (via WQMS)")} />
        <Row k="Price impact" v={<span data-testid="swap-review-impact" className={impact !== null && impact >= PRICE_IMPACT_WARN_BPS ? "warn-text" : ""}>{impact === null ? "Unknown" : impactLabel(impact)}</span>} mono />
        <Row k="Router" v={<span className="mono" title={review.router}>{shortHash(review.router)}</span>} />
      </div>

      {review.needsApproval && (
        <Notice tone="info" title="Two-step swap (exact approval)" icon="shieldCheck">
          Step 1 approves the exact amount ({formatUnits(BigInt(review.tokenIn.amountRaw), review.tokenIn.decimals, review.tokenIn.decimals)} {review.tokenIn.symbol}) for QWAP Router. Step 2 runs the swap. Uses 2 LMS one-time keys.
        </Notice>
      )}

      <div className="card tight">
        <Row k="From" v={review.fromLabel} />
        <Row k="Network fee (max)" v={formatUnits(BigInt(review.feeWei), 8) + " QMS"} mono />
        <Row k="Gas limit" v={Number(review.gasLimit).toLocaleString("en-US")} mono />
        <Row k="Signature" v={review.steps === 2 ? "2 LMS keys (#" + review.nextLeaf + ", #" + (review.nextLeaf + 1) + ")" : "LMS key #" + review.nextLeaf} />
      </div>

      {impact === null && <Notice tone="warn" title="Price impact unknown" icon="alert"><span data-testid="swap-review-impact-unknown">The wallet couldn't compare this trade with the current pool rate. Check the rate and minimum received before you swap.</span></Notice>}
      {impact !== null && impact >= PRICE_IMPACT_WARN_BPS && (
        <Notice tone={highImpact ? "danger" : "warn"} title={highImpact ? "Very high price impact" : "High price impact"} icon="alert">
          <span data-testid="swap-review-impact-warn">This trade's rate is about {impactLabel(impact)} worse than the current pool rate. The minimum received is based on this worse rate, so slippage does not protect you from it. A smaller amount gets a better rate.</span>
        </Notice>
      )}
      {highImpact && (
        <label className="check compact" data-testid="swap-impact-ack">
          <input type="checkbox" checked={impactAck} onChange={(e) => setImpactAck(e.target.checked)} />
          <span>I accept a price impact of about {impactLabel(impact!)} on this swap</span>
        </label>
      )}
      {review.tokenCapWarning && <Notice tone="warn" title="Token limit unavailable" icon="alert">{review.tokenCapWarning}</Notice>}
      {review.tokenProblem && <Notice tone="danger" title="Can't complete swap"><span data-testid="swap-token-problem">{review.tokenProblem}</span></Notice>}
      {!review.tokenProblem && review.insufficient && (
        <Notice tone="danger" title="Not enough QMS for gas">
          {review.fundsProblem === "unavailable" ? "Couldn't read your QMS balance for gas. Try again." : "Add QMS to cover the maximum network fee."}
        </Notice>
      )}
      {error && (
        <p className="err" role="alert" data-testid="swap-confirm-error">
          {error}
          {["FOREIGN_SIGNER", "LEAF_UNVERIFIED"].includes(errorCode) && (
            <> <button type="button" className="link strong" onClick={() => nav({ name: "foreign" })}>Open security review →</button></>
          )}
        </p>
      )}

      <div className="btn-row">
        <Button variant="ghost" onClick={back} disabled={busy}>Edit</Button>
        <Button icon="swap" busy={busy} disabled={expired || review.insufficient || (highImpact && !impactAck)} onClick={confirm} data-testid="swap-confirm-btn">
          {expired ? "Review expired" : busy && review.needsApproval ? "Approving & swapping…" : "Sign & swap"}
        </Button>
      </div>
      <p className="micro center-text">{expired ? "Go back and review again." : "This review is valid for " + secs + "s."}</p>
    </div>
  );
}

export function SwapSent({ sent, review, nav }: { sent: SwapSentView; review: SwapReviewView; nav: Nav }) {
  const inText = formatUnits(BigInt(review.tokenIn.amountRaw), review.tokenIn.decimals, review.tokenIn.decimals) + " " + review.tokenIn.symbol;
  const outText = formatUnits(BigInt(review.tokenOut.amountOutRaw), review.tokenOut.decimals, review.tokenOut.decimals) + " " + review.tokenOut.symbol;
  const title = sent.step1Failed
    ? sent.status === "pending" ? "Approval waiting for inclusion" : "Approval did not complete"
    : sent.status === "included"
      ? "Swap confirmed on chain"
      : sent.status === "reverted"
        ? "Swap reverted on chain"
        : "Swap waiting for inclusion";

  return (
    <div className="screen stack sent" data-testid="swap-sent-screen">
      <div className="success-badge"><Icon name={sent.status === "included" && !sent.step1Failed ? "check" : "alert"} size={34} /></div>
      <h2 className="center-text" data-testid="swap-sent-title">{title}</h2>
      <p className="lead center-text" style={{ overflowWrap: "anywhere" }}>
        {sent.step1Failed
          ? sent.status === "pending"
            ? "The approval was submitted and may still land, so the swap was not submitted. If it lands, QWAP Router can spend this exact " + review.tokenIn.symbol + " amount until it is used or revoked."
            : "Token approval did not confirm, so the swap was not submitted."
          : `${inText} → ≈ ${outText} signed with LMS key #${sent.leaf}.`}
      </p>
      {sent.status === "reverted" && !sent.step1Failed && (
        <Notice tone="danger" title="No tokens swapped">
          The transaction reverted (for example, price moved past your slippage limit). Your {review.tokenIn.symbol} stayed in your account.
          {sent.approveTxHash ? " The earlier approval may still let QWAP Router spend this exact " + review.tokenIn.symbol + " amount." : ""}
        </Notice>
      )}
      <div className="card tight">
        {sent.approveTxHash && (
          <Row
            k="Approval tx"
            v={<a href={txUrl(sent.approveTxHash)} target="_blank" rel="noopener noreferrer" className="mono">{shortHash(sent.approveTxHash)} <Icon name="external" size={12} /></a>}
          />
        )}
        {sent.txHash && (
          <Row
            k={sent.step1Failed ? "Transaction" : "Swap tx"}
            v={<a href={txUrl(sent.txHash)} target="_blank" rel="noopener noreferrer" className="mono" data-testid="swap-sent-tx">{shortHash(sent.txHash)} <Icon name="external" size={12} /></a>}
          />
        )}
        <Row k="UserOp" v={<span className="mono">{shortHash(sent.userOpHash)}</span>} />
        <Row k="Copy hash" v={<CopyButton value={sent.txHash ?? sent.userOpHash} compact />} />
      </div>
      <div className="grow" />
      <Button onClick={() => nav({ name: "activity" })} variant="soft" icon="activity">View activity</Button>
      <Button onClick={() => nav({ name: "home" })}>Done</Button>
    </div>
  );
}
