import { useMemo, useState } from "react";
import { CopyButton } from "./ui";

/** The 12 recovery words, numbered, in reading order. */
export function RecoveryWords({ words }: { words: string[] }) {
  return (
    <ol className="phrase-grid" data-testid="phrase-grid">
      {words.map((w, i) => (
        <li key={i}><span className="phrase-n">{i + 1}</span><span className="mono phrase-w" data-testid="phrase-word">{w}</span></li>
      ))}
    </ol>
  );
}

export function RecoveryWordsCard({ words }: { words: string[] }) {
  return (
    <div className="phrase-card stack-sm">
      <RecoveryWords words={words} />
      <div className="phrase-actions"><CopyButton value={words.join(" ")} label="Copy words" sensitive /></div>
    </div>
  );
}

/** Three distinct random positions (0-based, ascending) for the "check your words" step. */
export function quizPositions(count: number, picks = 3, rand: () => number = () => crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32): number[] {
  const all = Array.from({ length: count }, (_, i) => i);
  for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [all[i], all[j]] = [all[j]!, all[i]!]; }
  return all.slice(0, Math.min(picks, count)).sort((a, b) => a - b);
}

export const sameWord = (typed: string, word: string) => typed.trim().toLowerCase() === word;

/** Asks for three of the words back, so the owner proves they wrote them down before the backup is made. */
export function PhraseQuiz({ words, onPassed, onBack }: { words: string[]; onPassed: () => void; onBack: () => void }) {
  const positions = useMemo(() => quizPositions(words.length), [words]);
  const [typed, setTyped] = useState<string[]>(() => positions.map(() => ""));
  const [tried, setTried] = useState(false);
  const ok = positions.every((p, k) => sameWord(typed[k] ?? "", words[p]!));
  return (
    <div className="stack" data-testid="phrase-quiz">
      <p className="lead">Type these words from your recovery phrase to confirm you saved it.</p>
      <div className="quiz-grid">
        {positions.map((p, k) => (
          <label className="field" key={p}>
            <span className="field-label">Word #{p + 1}</span>
            <input className="mono" value={typed[k]} onChange={(e) => { const v = e.target.value; setTyped((t) => t.map((x, i) => (i === k ? v : x))); }} autoComplete="off" spellCheck={false} autoCapitalize="none" data-testid={"quiz-" + (p + 1)} />
          </label>
        ))}
      </div>
      {tried && !ok && <p className="err" role="alert" data-testid="quiz-error">Those words don't match. Check your written copy and try again.</p>}
      <div className="btn-row">
        <button type="button" className="btn btn-ghost" onClick={onBack}><span>Show words again</span></button>
        <button type="button" className="btn btn-primary" onClick={() => { setTried(true); if (ok) onPassed(); }} data-testid="quiz-submit"><span>Confirm</span></button>
      </div>
    </div>
  );
}
