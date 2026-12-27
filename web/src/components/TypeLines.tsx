import { useEffect, useMemo, useState } from "react";
import { usePrefersReducedMotion } from "../hooks";

export type TermLine = { n: string; k: string; v: string; note?: string; accent?: boolean };

export function TypeLines({ lines }: { lines: TermLine[] }) {
  const reduce = usePrefersReducedMotion();
  const total = useMemo(
    () => lines.reduce((n, line) => n + line.v.length + (line.note?.length ?? 0) + 1, 0),
    [lines],
  );
  const [count, setCount] = useState(reduce ? total : 0);

  useEffect(() => {
    if (reduce) {
      setCount(total);
      return;
    }
    setCount(0);
    const id = window.setInterval(() => {
      setCount((c) => {
        if (c >= total) {
          window.clearInterval(id);
          return c;
        }
        return c + 1;
      });
    }, 16);
    return () => window.clearInterval(id);
  }, [total, reduce]);

  let used = 0;
  return (
    <div className="term-body">
      {lines.map((line) => {
        const start = used;
        const valueLen = line.v.length;
        const noteLen = line.note?.length ?? 0;
        used += valueLen + noteLen + 1;
        if (count <= start && !reduce) return null;
        const local = Math.max(0, count - start);
        const valueBudget = Math.min(valueLen, local);
        const noteBudget = line.note ? Math.min(noteLen, Math.max(0, local - valueLen)) : 0;
        return (
          <div key={line.n}>
            <span className="c">{line.n}</span> {line.k.padEnd(8, "\u00a0")}
            <span className={line.accent ? "k" : "w"}>{line.v.slice(0, valueBudget)}</span>
            {line.note && noteBudget > 0 ? <span className="c"> {line.note.slice(0, noteBudget)}</span> : null}
          </div>
        );
      })}
      <span className="cur" />
    </div>
  );
}
