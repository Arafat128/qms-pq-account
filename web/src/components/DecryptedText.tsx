import { useEffect, useState } from "react";
import { usePrefersReducedMotion } from "../hooks";

const GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#$%&*+";

export function DecryptedText({ text, className }: { text: string; className?: string }) {
  const reduce = usePrefersReducedMotion();
  const [shown, setShown] = useState(reduce ? text : scramble(text, 0));

  useEffect(() => {
    if (reduce) {
      setShown(text);
      return;
    }
    let frame = 0;
    const total = Math.max(12, text.replace(/\s/g, "").length + 8);
    const id = window.setInterval(() => {
      frame += 1;
      setShown(scramble(text, frame / total));
      if (frame >= total) window.clearInterval(id);
    }, 36);
    return () => window.clearInterval(id);
  }, [text, reduce]);

  return (
    <span className={className} aria-label={text}>
      {shown}
    </span>
  );
}

function scramble(text: string, progress: number) {
  const chars = [...text];
  const reveal = Math.floor(chars.filter((c) => c !== " ").length * Math.min(1, progress));
  let seen = 0;
  return chars
    .map((ch) => {
      if (ch === " " || ch === "\n") return ch;
      seen += 1;
      if (seen <= reveal) return ch;
      return GLYPHS[Math.floor(Math.random() * GLYPHS.length)];
    })
    .join("");
}
