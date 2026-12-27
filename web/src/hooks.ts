import { useEffect, useState } from "react";

export function usePrefersReducedMotion() {
  const [reduce, setReduce] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(prefers-reduced-motion: reduce)").matches : false,
  );
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduce(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return reduce;
}

export type LiveStats = {
  pqAccounts?: number;
  pqUserOps?: number;
  blockNumber?: number;
  bundlerOnline?: boolean;
  live?: boolean;
};

export function useLiveStats() {
  const [stats, setStats] = useState<LiveStats>({});
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const r = await fetch("/api/stats", { cache: "no-store" });
        if (!r.ok) return;
        const data = (await r.json()) as LiveStats & { ok?: boolean };
        if (!cancelled && data.ok !== false) setStats(data);
      } catch {
        /* keep last live values */
      }
    };
    load();
    const t = setInterval(load, 15000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, []);
  return stats;
}

export function formatCount(n?: number) {
  return n === undefined || !Number.isFinite(n) ? "—" : n.toLocaleString("en-US");
}
