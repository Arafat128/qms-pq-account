import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { AllowlistStatusView, TokenBalanceView, TokenPolicyView } from "../../../shared/messages";
import { formatUnits, validateAddress } from "../../../shared/validate";
import { api, errorText } from "../../api";
import { Button, Countdown, toast } from "../../components/ui";
import type { Nav } from "../PopupApp";
import { ScreenHead } from "./Send";

export function TokenPolicy({ nav }: { nav: Nav }) {
  const [tokens, setTokens] = useState<TokenBalanceView[]>([]);
  const [token, setToken] = useState("");
  const [customToken, setCustomToken] = useState("");
  const [policy, setPolicy] = useState<TokenPolicyView | null>(null);
  const [limitVal, setLimitVal] = useState("");
  const [target, setTarget] = useState("");
  const [allow, setAllow] = useState<AllowlistStatusView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api({ type: "listTokenBalances" }).then((list) => { setTokens(list); setToken((t) => t || list[0]?.address || ""); }, (e) => setError(errorText(e)));
  }, []);

  const selected = tokens.find((t) => t.address.toLowerCase() === token.toLowerCase());
  const decimals = selected?.decimals ?? 18;
  const symbol = selected?.symbol ?? "tokens";

  const loadPolicy = useCallback(() => {
    if (!token) return;
    api({ type: "getTokenPolicy", token }).then(setPolicy, (e) => { setPolicy(null); setError(errorText(e)); });
  }, [token]);
  useEffect(() => { setPolicy(null); loadPolicy(); }, [loadPolicy]);

  const run = async (kind: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(kind); setError(null);
    try { await fn(); toast(done); loadPolicy(); if (allow && target) await checkAllowlist(); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(null); }
  };

  const checkAllowlist = async () => {
    const check = validateAddress(target.trim());
    if (!check.ok) { setError(check.error); return; }
    setError(null);
    try { setAllow(await api({ type: "getAllowlistStatus", target: check.address })); } catch (e) { setError(errorText(e)); }
  };

  const fmt = (raw: string) => `${formatUnits(BigInt(raw), Math.min(6, decimals), decimals)} ${symbol}`;

  return (
    <div className="screen stack" data-testid="token-policy-screen">
      <ScreenHead title="Token limits & allowlist" onBack={() => nav({ name: "settings" })} />
      {error && <p className="err" role="alert" data-testid="policy-error">{error}</p>}

      <section className="card tight stack-sm" data-testid="token-limit-card">
        <span className="eyebrow">Token daily limit</span>
        <label className="field"><span className="field-label">Token</span>
          <select className="mono sm" value={selected ? token : ""} onChange={(e) => setToken(e.target.value)} data-testid="policy-token">
            {!selected && <option value="">{token ? token : "Choose a token"}</option>}
            {tokens.map((t) => <option key={t.address} value={t.address}>{t.symbol}</option>)}
          </select>
        </label>
        <form className="inline-form" onSubmit={(e: FormEvent) => {
          e.preventDefault();
          const check = validateAddress(customToken.trim());
          if (!check.ok) { setError(check.error); return; }
          setError(null); setToken(check.address);
        }}>
          <input className="mono sm" value={customToken} onChange={(e) => setCustomToken(e.target.value)} placeholder="Or paste a token address" spellCheck={false} data-testid="policy-token-custom" />
          <Button type="submit" variant="soft" disabled={!customToken.trim()}>Use</Button>
        </form>

        {policy && !policy.deployed && <p className="micro">This account is not deployed yet. Send from it once, then set token limits.</p>}
        {policy && policy.deployed && !policy.supported && (
          <p className="micro" data-testid="policy-unsupported">This account's contract has no per-token daily limits. Its token transfers are not capped by the account.</p>
        )}
        {policy?.supported && (
          <>
            <div className="row"><span className="row-k">Current limit</span><span className="row-v mono" data-testid="policy-limit">{fmt(policy.limit ?? "0")}</span></div>
            {policy.remainingToday !== null && <div className="row"><span className="row-k">Remaining today</span><span className="row-v mono">{fmt(policy.remainingToday)}</span></div>}
            {policy.limit === "0" && <p className="micro" data-testid="policy-zero">The limit is 0, so this account cannot send or approve this token. Set a limit above 0 to allow it.</p>}
            {policy.pending && (
              <div className="row">
                <span className="micro">Increase to <b>{fmt(policy.pending.value)}</b>{policy.chainTime !== null && <> in <Countdown until={policy.pending.executeAfter} chainTime={policy.chainTime} /></>}</span>
                <button type="button" className="link" disabled={busy !== null} data-testid="policy-cancel" onClick={() => void run("cancel", () => api({ type: "cancelTokenDailyLimitIncrease", token }), "Token limit increase cancelled")}>Cancel</button>
              </div>
            )}
            <form className="inline-form stack-sm" onSubmit={(e: FormEvent) => {
              e.preventDefault();
              if (!limitVal.trim() || busy) return;
              void run("limit", () => api({ type: "setTokenDailyLimit", token, limit: limitVal.trim() }), "Token limit update sent").then(() => setLimitVal(""));
            }}>
              <input className="mono sm" value={limitVal} onChange={(e) => setLimitVal(e.target.value)} placeholder={`New daily limit in ${symbol}`} inputMode="decimal" data-testid="policy-limit-input" />
              <span className="micro">Lowering takes effect immediately. Raising waits for the security delay (48 hours by default). Uses 1 signing key.</span>
              <Button type="submit" busy={busy === "limit"} disabled={!limitVal.trim() || busy !== null} data-testid="policy-limit-save">Save token limit</Button>
            </form>
          </>
        )}
      </section>

      <section className="card tight stack-sm" data-testid="allowlist-card">
        <span className="eyebrow">Allowlist</span>
        <p className="micro">Allowlisted recipients and spenders skip the daily limits. Adding waits for the security delay; removing is immediate.</p>
        <input className="mono sm" value={target} onChange={(e) => { setTarget(e.target.value); setAllow(null); }} placeholder="Recipient or spender address" spellCheck={false} data-testid="allowlist-input" />
        {allow && (
          <p className="micro" data-testid="allowlist-status">
            {allow.allowed ? "Allowlisted." : allow.pendingAfter !== null ? <>Add pending{allow.chainTime !== null && <>, active in <Countdown until={allow.pendingAfter} chainTime={allow.chainTime} /></>}.</> : "Not allowlisted."}
          </p>
        )}
        <div className="btn-row">
          <Button variant="ghost" disabled={!target.trim() || busy !== null} onClick={() => void checkAllowlist()} data-testid="allowlist-check">Check</Button>
          <Button variant="soft" busy={busy === "allow-add"} disabled={!target.trim() || busy !== null} data-testid="allowlist-add" onClick={() => {
            const check = validateAddress(target.trim());
            if (!check.ok) { setError(check.error); return; }
            void run("allow-add", () => api({ type: "setAllowlisted", target: check.address, allowed: true }), "Allowlist add sent");
          }}>Add</Button>
          <Button variant="danger" busy={busy === "allow-remove"} disabled={!target.trim() || busy !== null} data-testid="allowlist-remove" onClick={() => {
            const check = validateAddress(target.trim());
            if (!check.ok) { setError(check.error); return; }
            void run("allow-remove", () => api({ type: "setAllowlisted", target: check.address, allowed: false }), "Allowlist removal sent");
          }}>Remove</Button>
        </div>
      </section>
    </div>
  );
}
