import { useEffect, useState } from "react";
import type { ActivityItem } from "../../../shared/messages";
import { DEFAULT_TOKENS } from "../../../shared/tokens";
import { EXPLORER_URL, txUrl } from "../../../shared/constants";
import { ACTIVITY_LABELS, type ActivityKind } from "../../../shared/txClassify";
import { formatUnits, shortAddress } from "../../../shared/validate";
import { api } from "../../api";
import { Icon, type IconName } from "../../components/Icon";
import { TokenIcon } from "../../components/TokenIcon";

function ago(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return new Date(ts).toLocaleDateString();
}

const ICONS: Record<ActivityKind, { icon: IconName; cls: string }> = {
  send: { icon: "arrowUpRight", cls: "send" },
  receive: { icon: "arrowDownLeft", cls: "receive" },
  swap: { icon: "swap", cls: "swap" },
  "liquidity-add": { icon: "droplet", cls: "liq-add" },
  "liquidity-remove": { icon: "dropletMinus", cls: "liq-rem" },
  approval: { icon: "shieldCheck", cls: "approval" },
  transfer: { icon: "arrowUpRight", cls: "send" },
  contract: { icon: "code", cls: "contract" },
  "daily-limit": { icon: "sliders", cls: "rotation" },
  rotation: { icon: "refresh", cls: "rotation" },
  "rotation-proposed": { icon: "refresh", cls: "rotation" },
  "rotation-cancelled": { icon: "refresh", cls: "rotation" },
};

const SUBTITLES: Partial<Record<ActivityKind, string>> = {
  rotation: "New LMS key active",
  "rotation-proposed": "Activates after security delay",
  "rotation-cancelled": "Pending key change removed",
};

function swapTitle(it: ActivityItem): string | null {
  if (it.kind !== "swap" || !it.method || !it.method.startsWith("Swap ")) return null;
  if (it.swapOut) {
    const out = it.swapOut;
    const dec = it.decimals ?? DEFAULT_TOKENS.find((t) => t.symbol === it.symbol)?.decimals;
    if (it.tokenAmount && dec !== undefined && dec !== null && it.symbol) {
      return "Swap " + formatUnits(BigInt(it.tokenAmount), dec, dec) + " " + it.symbol + " → " + formatUnits(BigInt(out.amountRaw), out.decimals, out.decimals) + " " + out.symbol;
    }
  }
  return it.method;
}

function title(it: ActivityItem): string {
  if (it.kind === "receive" && it.via === "swap") return "Swap Received";
  const swap = swapTitle(it);
  if (swap) return swap;
  return ACTIVITY_LABELS[it.kind] ?? "Transaction";
}

function amount(it: ActivityItem): { text: string; tone: "in" | "out" | "accent" } {
  if (it.kind === "receive") {
    const sym = it.symbol ?? "QMS";
    const val = it.decimals === null ? it.valueWei : formatUnits(BigInt(it.valueWei), Math.min(6, it.decimals ?? 18), it.decimals ?? 18);
    return { text: `+${val} ${sym}`, tone: "in" };
  }
  if (it.kind === "approval") {
    const sym = it.symbol ?? "Token";
    if (it.unlimited) return { text: `Unlimited ${sym}`, tone: "accent" };
    if (it.tokenAmount && it.decimals !== undefined && it.decimals !== null) {
      return { text: `${formatUnits(BigInt(it.tokenAmount), Math.min(4, it.decimals), it.decimals)} ${sym}`, tone: "accent" };
    }
    return { text: sym, tone: "accent" };
  }
  if (it.kind === "transfer" && it.tokenAmount) {
    const sym = it.symbol ?? "tokens";
    const val = it.decimals === null || it.decimals === undefined
      ? it.tokenAmount
      : formatUnits(BigInt(it.tokenAmount), Math.min(6, it.decimals), it.decimals);
    return { text: `-${val} ${sym}`, tone: "out" };
  }
  const wei = /^\d+$/.test(it.valueWei) ? BigInt(it.valueWei) : 0n;
  if (wei > 0n) {
    return { text: `-${formatUnits(wei, 6)} QMS`, tone: "out" };
  }
  if (it.kind === "send") return { text: "-0 QMS", tone: "out" };
  return { text: "", tone: "accent" };
}

function subtitle(it: ActivityItem): string {
  if (it.status === "reverted" && it.reason) return it.reason;
  if (it.kind === "receive") return it.from ? `From ${shortAddress(it.from)}` : "Incoming";
  if (it.kind === "approval") return it.spender ? `Spender ${shortAddress(it.spender)}` : it.to ? shortAddress(it.to) : "Token approval";
  if (it.kind === "transfer") return it.spender ? `To ${shortAddress(it.spender)}` : it.to ? `To ${shortAddress(it.to)}` : "Token transfer";
  if (swapTitle(it)) return "QWAP DEX";
  if (it.kind === "swap" || it.kind === "liquidity-add" || it.kind === "liquidity-remove") {
    return it.method ? it.method : it.to ? shortAddress(it.to) : "DEX";
  }
  if (it.kind === "daily-limit") return it.method ?? "Spending policy";
  if (it.kind === "contract") return it.to ? `Contract ${shortAddress(it.to)}` : "Contract call";
  if (it.kind === "send") return it.to ? `To ${shortAddress(it.to)}` : "Sent";
  return SUBTITLES[it.kind] ?? "";
}

const keyOf = (it: ActivityItem) => it.kind === "receive"
  ? `rx:${it.txHash ?? ""}:${it.token ?? "qms"}:${it.logIndex ?? ""}:${it.at}`
  : `${it.userOpHash ?? it.txHash ?? ""}:${it.at}`;

/** Background incoming scan + legacy tx enrichment run asynchronously, so poll briefly. */
const REFRESH_MS = [2_500, 7_000, 14_000, 25_000];

export function Activity() {
  const [items, setItems] = useState<ActivityItem[] | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => api({ type: "getActivity" }).then((r) => { if (alive) setItems(r); }, () => { if (alive) setItems((p) => p ?? []); });
    void load();
    const timers = REFRESH_MS.map((ms) => setTimeout(() => void load(), ms));
    return () => { alive = false; timers.forEach(clearTimeout); };
  }, []);

  return (
    <div className="screen stack">
      <div className="screen-head spread">
        <h2>Activity</h2>
        <a className="link accent-link" href={EXPLORER_URL} target="_blank" rel="noopener noreferrer">Explorer <Icon name="external" size={12} /></a>
      </div>
      {items === null && <div className="skeleton list-skel" />}
      {items?.length === 0 && (
        <div className="empty">
          <Icon name="activity" size={28} />
          <p>No transactions yet.</p>
        </div>
      )}
      <ul className="activity" data-testid="activity-list">
        {items?.map((it) => {
          const ic = ICONS[it.kind] ?? { icon: "code" as IconName, cls: "contract" };
          const amt = amount(it);
          const statusLabel = it.status === "pending" ? "Pending" : it.status === "reverted" ? "Failed" : null;
          const sym = it.symbol ?? (it.kind === "send" || it.kind === "receive" ? "QMS" : null);
          return (
            <li key={keyOf(it)}>
              <a href={it.txHash ? txUrl(it.txHash) : EXPLORER_URL} target="_blank" rel="noopener noreferrer" className="act-item" data-kind={it.kind}>
                {sym ? (
                  <span className="act-token-wrap">
                    <TokenIcon symbol={sym} size={36} />
                    <span className={"act-mini-badge " + ic.cls}><Icon name={ic.icon} size={10} /></span>
                  </span>
                ) : (
                  <span className={"act-icon " + ic.cls}><Icon name={ic.icon} size={16} /></span>
                )}
                <span className="act-main">
                  <span className="act-title-row">
                    <strong style={it.kind === "swap" ? { overflowWrap: "anywhere" } : undefined}>{title(it)}</strong>
                    {statusLabel && <span className={"status-pill " + (it.status === "reverted" ? "fail" : "pend")}>{statusLabel}</span>}
                  </span>
                  <span className="muted act-sub">{subtitle(it)} · {ago(it.at)}</span>
                </span>
                <span className={"act-amt mono " + amt.tone}>
                  {amt.text}
                  <Icon name="external" size={11} />
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
