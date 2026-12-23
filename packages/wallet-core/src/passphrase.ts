export interface PassphraseCheck { ok: boolean; bits: number; problems: string[] }

export const MIN_PASSPHRASE_CHARS = 12;
export const MAX_PASSPHRASE_CHARS = 1024;
export const MIN_PASSPHRASE_BITS = 64;
/** Daily wallet password (unlocks the vault on this device; backups are protected by the 12-word recovery phrase). */
export const MIN_PASSWORD_CHARS = 12;
export const MIN_PASSWORD_BITS = 64;

const COMMON = [
  "password", "qwerty", "asdfgh", "zxcvbn", "123456", "654321", "letmein", "welcome", "admin", "iloveyou", "monkey",
  "dragon", "abc123", "111111", "000000", "football", "baseball", "master", "sunshine", "princess", "trustno1",
  "wallet", "bitcoin", "ethereum", "crypto", "secret", "qms", "metamask", "seedphrase", "passphrase",
];

const deleet = (s: string) => s.replace(/0/g, "o").replace(/[1!|]/g, "i").replace(/3/g, "e").replace(/[4@]/g, "a")
  .replace(/[5$]/g, "s").replace(/7/g, "t").replace(/8/g, "b");

/** Normalization applied before any key derivation, so the same passphrase typed on any OS derives the same key. */
export const normalizePassphrase = (p: string): string => p.normalize("NFKC");

/**
 * Conservative strength estimate: character-pool entropy per character, with repeats, keyboard/alphabet
 * sequences and common words discounted. Requires at least 64 bits and 12 characters.
 */
export function checkPassphrase(p: unknown, minChars = MIN_PASSPHRASE_CHARS, minBits = MIN_PASSPHRASE_BITS): PassphraseCheck {
  if (typeof p !== "string") return { ok: false, bits: 0, problems: ["passphrase must be a string"] };
  const s = normalizePassphrase(p);
  const cps = [...s];
  const problems: string[] = [];
  if (cps.length < minChars) problems.push("use at least " + minChars + " characters");
  if (cps.length > MAX_PASSPHRASE_CHARS) problems.push("use at most " + MAX_PASSPHRASE_CHARS + " characters");
  if (s !== s.trim()) problems.push("remove leading or trailing spaces");
  if (/[\u0000-\u001f\u007f]/.test(s)) problems.push("remove control characters");

  let pool = 0;
  if (/[a-z]/.test(s)) pool += 26;
  if (/[A-Z]/.test(s)) pool += 26;
  if (/[0-9]/.test(s)) pool += 10;
  if (/ /.test(s)) pool += 1;
  if (/[!-/:-@[-`{-~]/.test(s)) pool += 33;
  if (/[^\x00-\x7f]/.test(s)) pool += 100;
  const perChar = pool > 1 ? Math.log2(pool) : 0;

  let eff = 0;
  for (let i = 0; i < cps.length; i++) {
    const c = cps[i].codePointAt(0)!, prev = i ? cps[i - 1].codePointAt(0)! : -10;
    const prev2 = i > 1 ? cps[i - 2].codePointAt(0)! : -10;
    if (c === prev) eff += 0.1;
    else if (Math.abs(c - prev) === 1 && c - prev === prev - prev2) eff += 0.2;
    else eff += 1;
  }
  const lower = deleet(s.toLowerCase());
  let wordChars = 0;
  for (const w of COMMON) {
    let idx = lower.indexOf(w);
    while (idx >= 0) { wordChars += w.length; idx = lower.indexOf(w, idx + w.length); }
  }
  const distinct = new Set(cps).size;
  if (distinct < Math.min(6, minChars)) problems.push("use more different characters");
  let bits = Math.max(0, eff - wordChars) * perChar + (wordChars ? 10 : 0);
  bits = Math.min(bits, distinct * 8);
  bits = Math.floor(bits);
  if (bits < minBits) problems.push("too guessable: add more random words or characters");
  return { ok: problems.length === 0, bits, problems };
}

/** The wallet password: at least 12 characters and about 64 bits by the same conservative estimate (Argon2id 64 MiB stretches it). */
export const checkPassword = (p: unknown): PassphraseCheck => {
  const c = checkPassphrase(p, MIN_PASSWORD_CHARS, MIN_PASSWORD_BITS);
  return { ...c, problems: c.problems.map((x) => x.replace("passphrase", "password")) };
};
