import { useEffect, useState } from "react";
import type { ActivityItem } from "../../../shared/messages";
import { EXPLORER_URL, txUrl } from "../../../shared/constants";
import { formatUnits, shortAddress } from "../../../shared/validate";
import { api } from "../../api";
import { Icon } from "../../components/Icon";

const ago = (t: number) => {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString();
};

const TITLES: Record<ActivityItem["kind"], string> = { send: "Sent", rotation: "Key rotated", "rotation-proposed": "Key rotation proposed", "rotation-cancelled": "Key rotation cancelled" };
const SUBTITLES: Record<ActivityItem["kind"], string> = { send: "", rotation: "New LMS key active", "rotation-proposed": "Activates after the security delay", "rotation-cancelled": "Pending key change removed" };

export function Activity() {
  const [items, setItems] = useState<ActivityItem[] | null>(null);
  useEffect(() => { api({ type: "getActivity" }).then(setItems, () => setItems([])); }, []);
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
          <li key={it.userOpHash ?? it.txHash ?? String(it.at)}>
            <a href={it.txHash ? txUrl(it.txHash) : EXPLORER_URL} target="_blank" rel="noopener noreferrer" className="act-item">
              <span className={`act-icon ${it.kind === "send" ? "send" : "rotation"}`}><Icon name={it.kind === "send" ? "send" : "refresh"} size={16} /></span>
              <span className="act-main">
                <strong>{TITLES[it.kind]}{it.status && it.status !== "included" ? ` (${it.status})` : ""}</strong>
                <span className="muted">{it.kind === "send" && it.to ? `To ${shortAddress(it.to)}` : SUBTITLES[it.kind]} · {ago(it.at)}</span>
              </span>
              <span className="act-amt mono">{it.kind === "send" ? `−${formatUnits(BigInt(it.valueWei), 8)}` : ""}<Icon name="external" size={12} /></span>
            </a>
          </li>
        ))}
      </ul>
      <a className="link center-text" href={EXPLORER_URL} target="_blank" rel="noopener noreferrer">Open QMS explorer</a>
    </div>
  );
}
