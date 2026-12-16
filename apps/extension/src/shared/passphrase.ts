import { MIN_PASSPHRASE_LENGTH, MIN_PASSPHRASE_SCORE } from "./constants";

export interface Strength { score: 0 | 1 | 2 | 3 | 4; bits: number; label: string; hints: string[] }
const LABELS = ["Very weak", "Weak", "Fair", "Strong", "Excellent"] as const;
const COMMON = ["password", "passw0rd", "qwerty", "letmein", "welcome", "admin", "iloveyou", "monkey", "dragon", "wallet", "crypto", "bitcoin", "ethereum", "secret", "abc123", "123456", "111111", "qms", "quantum", "master", "login", "football", "sunshine"];
const SEQUENCES = ["abcdefghijklmnopqrstuvwxyz", "0123456789", "qwertyuiop", "asdfghjkl", "zxcvbnm"];

function sequencePenalty(p: string): number {
  const s = p.toLowerCase();
  let pen = 0;
  for (const seq of SEQUENCES) {
    for (let i = 0; i + 4 <= seq.length; i++) {
      const frag = seq.slice(i, i + 4);
      if (s.includes(frag) || s.includes([...frag].reverse().join(""))) pen += 8;
    }
  }
  return pen;
}

export function scorePassphrase(p: string): Strength {
  const hints: string[] = [];
  if (!p) return { score: 0, bits: 0, label: LABELS[0], hints: ["Use at least 12 characters, or four random words"] };
  let pool = 0;
  if (/[a-z]/.test(p)) pool += 26;
  if (/[A-Z]/.test(p)) pool += 26;
  if (/[0-9]/.test(p)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(p)) pool += 33;
  const unique = new Set(p).size;
  let bits = Math.min(p.length, unique * 2) * Math.log2(Math.max(pool, 2));
  const lower = p.toLowerCase();
  for (const w of COMMON) if (lower.includes(w)) { bits -= 18; hints.push("Avoid common words like \"" + w + "\""); break; }
  if (/(.)\1{2,}/.test(p)) { bits -= 12; hints.push("Avoid repeated characters"); }
  const seq = sequencePenalty(p);
  if (seq) { bits -= seq; hints.push("Avoid keyboard or number sequences"); }
  if (p.length < MIN_PASSPHRASE_LENGTH) hints.push(`Use at least ${MIN_PASSPHRASE_LENGTH} characters`);
  if (pool <= 26 && p.length < 20) hints.push("Mix in capitals, digits or symbols, or use more words");
  bits = Math.max(0, Math.round(bits));
  const score = (bits < 40 ? 0 : bits < 60 ? 1 : bits < 80 ? 2 : bits < 100 ? 3 : 4) as Strength["score"];
  const capped = (p.length < MIN_PASSPHRASE_LENGTH ? Math.min(score, 1) : score) as Strength["score"];
  return { score: capped, bits, label: LABELS[capped], hints };
}

export const isAcceptablePassphrase = (p: string) => p.length >= MIN_PASSPHRASE_LENGTH && p.length <= 1024 && scorePassphrase(p).score >= MIN_PASSPHRASE_SCORE;
