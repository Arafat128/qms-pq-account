import { useEffect, useState } from "react";
import type { ActivityItem } from "../../../shared/messages";
import { EXPLORER_URL, txUrl } from "../../../shared/constants";
import { formatUnits, shortAddress } from "../../../shared/validate";
import { api } from "../../api";
import { Icon } from "../../components/Icon";

const ago = (t: number) => {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return new Date(t).toLocaleDateString();
};

const TITLES: Record<ActivityItem["kind"], string> = { send: "Sent", rotation: "Key rotated", "rotation-proposed": "Key rotation proposed", "rotation-cancelled": "Key rotation cancelled", receive: "Received" };
const SUBTITLES: Record<ActivityItem["kind"], string> = { send: "", rotation: "New LMS key active", "rotation-proposed": "Activates after the security delay", "rotation-cancelled": "Pending key change removed", receive: "" };

const title = (it: ActivityItem) => (it.kind === "receive" && it.via === "swap" ? "Received from your swap" : TITLES[it.kind]);

function amount(it: ActivityItem): string {
  if (it.kind === "send") return "−" + formatUnits(BigInt(it.valueWei), 8);
  if (it.kind !== "receive") return "";
  const v = BigInt(it.valueWei);
  if (it.decimals === null || it.decimals === undefined) return "+" + v.toLocaleString("en-US") + " raw units " + (it.symbol ?? "");
  return "+" + formatUnits(v, 6, it.decimals) + " " + (it.symbol ?? "");
}

const subtitle = (it: ActivityItem) =>
  it.kind === "send" && it.to ? "To " + shortAddress(it.to)
    : it.kind === "receive" ? (it.via === "swap" ? "Swap output" : "From " + (it.from ? shortAddress(it.from) : "unknown"))
      : SUBTITLES[it.kind];

const keyOf = (it: ActivityItem) => it.kind === "receive"
  ? "r:" + it.txHash + ":" + (it.token ?? "native") + ":" + (it.logIndex ?? "") + ":" + (it.from ?? "")
  : it.userOpHash ?? it.txHash ?? String(it.at);

/** Incoming transfers are found by a background scan, so re-read the list a few times while the screen is open. */
const REFRESH_MS = [3_000, 8_000, 15_000, 25_000, 40_000];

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
      <div className="screen-head"><h2>Activity</h2></div>
      {items === null && <div className="skeleton list-skel" />}
      {items?.length === 0 && (
        <div className="empty">
          <Icon name="activity" size={28} />
          <p>No transactions yet.</p>
        </div>
      )}
      <ul className="activity" data-testid="activity-list">
        {items?.map((it) => (
          <li key={keyOf(it)}>
            <a href={it.txHash ? txUrl(it.txHash) : EXPLORER_URL} target="_blank" rel="noopener noreferrer" className="act-item" data-kind={it.kind}>
              <span className={"act-icon " + (it.kind === "send" ? "send" : it.kind === "receive" ? "receive" : "rotation")}><Icon name={it.kind === "send" ? "send" : it.kind === "receive" ? "receive" : "refresh"} size={16} /></span>
              <span className="act-main">
                <strong>{title(it)}{it.status && it.status !== "included" ? " (" + it.status + ")" : ""}</strong>
                <span className="muted">{subtitle(it)} · {ago(it.at)}</span>
              </span>
              <span className={"act-amt mono" + (it.kind === "receive" ? " in" : "")}>{amount(it)}<Icon name="external" size={12} /></span>
            </a>
          </li>
        ))}
      </ul>
      <a className="link center-text" href={EXPLORER_URL} target="_blank" rel="noopener noreferrer">Open QMS explorer</a>
    </div>
  );
}
