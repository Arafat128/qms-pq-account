import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";

/** Words in a PQ Wallet recovery phrase: standard BIP-39 English, 128 bits of entropy plus a 4-bit checksum. */
export const RECOVERY_WORDS = 12;

/** Lower-case, single-spaced form of a valid 12-word BIP-39 phrase, or null if it is not one. */
export function normalizeRecoveryPhrase(p: unknown): string | null {
  if (typeof p !== "string" || p.length > 400) return null;
  const words = p.normalize("NFKD").toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (words.length !== RECOVERY_WORDS) return null;
  const m = words.join(" ");
  return validateMnemonic(m, wordlist) ? m : null;
}

export const isRecoveryPhrase = (p: unknown): boolean => normalizeRecoveryPhrase(p) !== null;

/** A fresh 12-word phrase from the platform CSPRNG (crypto.getRandomValues via @scure/bip39). */
export const newRecoveryPhrase = (): string => generateMnemonic(wordlist, 128);

/** True for a word of the BIP-39 English list (for per-word hints while typing). */
export const isRecoveryWord = (w: string): boolean => wordlist.includes(w.toLowerCase());
