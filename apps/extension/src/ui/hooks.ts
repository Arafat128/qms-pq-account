import { useEffect, useState } from "react";
import { api } from "./api";

export function useActivityPing(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    let last = 0;
    const ping = () => {
      const now = Date.now();
      if (now - last < 5000) return;
      last = now;
      api({ type: "activity" }).catch(() => undefined);
    };
    window.addEventListener("pointerdown", ping, true);
    window.addEventListener("keydown", ping, true);
    return () => {
      window.removeEventListener("pointerdown", ping, true);
      window.removeEventListener("keydown", ping, true);
    };
  }, [enabled]);
}

export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** True once `active` has stayed true for `ms`; resets when `active` turns false or the component unmounts. */
export function useSlowAfter(active: boolean, ms = 4000): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!active) return;
    const t = setTimeout(() => setSlow(true), ms);
    return () => clearTimeout(t);
  }, [active, ms]);
  return slow;
}
