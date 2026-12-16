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
