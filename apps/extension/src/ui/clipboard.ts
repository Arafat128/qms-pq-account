import { CLIPBOARD_CLEAR_MS } from "../shared/constants";

let timer: ReturnType<typeof setTimeout> | undefined;
let pending = false;

async function clear() {
  if (!pending) return;
  pending = false;
  try {
    await navigator.clipboard.writeText("");
  } catch {
    /* the page may have lost focus; nothing else we can do without extra permissions */
  }
}

/** Copies text and wipes the clipboard after CLIPBOARD_CLEAR_MS. Sensitive copies are also wiped when the page closes. */
export async function copyWithAutoClear(text: string, opts: { sensitive?: boolean } = {}): Promise<number> {
  await navigator.clipboard.writeText(text);
  pending = true;
  clearTimeout(timer);
  timer = setTimeout(() => void clear(), CLIPBOARD_CLEAR_MS);
  if (opts.sensitive) window.addEventListener("pagehide", () => void clear(), { once: true });
  return CLIPBOARD_CLEAR_MS / 1000;
}
