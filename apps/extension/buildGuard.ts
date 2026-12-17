// R5 build guard: finds dynamic code execution and remote scripts in build output, and checks the manifest CSP.
// The manifest CSP (script-src 'self', no unsafe-eval) is the main protection; this guard catches code that would
// rely on it being loosened, including indirect forms such as globalThis["ev" + "al"].

const BT = String.fromCharCode(96);
const STR = "(?:\"(?:[^\"\\\\\n]|\\\\.)*\"|'(?:[^'\\\\\n]|\\\\.)*'|" + BT + "(?:[^" + BT + "\\\\$]|\\\\.)*" + BT + ")";
const litRe = () => new RegExp(STR, "g");

const unquote = (s: string) => s.slice(1, -1).replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[^ux])/g, (_, e: string) => {
  if (e[0] === "u" || e[0] === "x") { const h = e.replace(/^u\{?|\}$/g, ""); const n = parseInt(h, 16); return Number.isFinite(n) ? String.fromCodePoint(n) : _; }
  return ({ n: "\n", t: "\t", r: "\r" } as Record<string, string>)[e] ?? e;
});

/** Joins chains of string literals added with + ("ev" + "al" -> "eval"), so split names are seen whole. */
export function foldStringConcat(code: string): string {
  const re = new RegExp("(" + STR + ")(?:\\s*\\+\\s*(" + STR + "))+", "g");
  return code.replace(re, (m) => JSON.stringify([...m.matchAll(litRe())].map((x) => unquote(x[0])).join("")));
}

const decodeEscapes = (code: string) => code.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})/g, (_, a, b, c) => {
  const n = parseInt(a ?? b ?? c, 16);
  return n < 128 ? String.fromCharCode(n) : _;
});

const RULES: [string, RegExp][] = [
  ["eval", /(?<![\w$.])eval\s*\??\.?\s*\(/],
  ["eval reference", /(?:globalThis|window|self|global)\s*(?:\??\.\s*eval\b|(?:\??\.)?\s*\[\s*["'`]eval["'`]\s*\])/],
  ["Function constructor", /\bnew\s+Function\b|(?<![\w$.])Function\s*\??\.?\s*\(/],
  ["Function name in brackets", /\[\s*["'`]Function["'`]\s*\]/],
  ["constructor call", /(?:\.\s*constructor|\[\s*["'`]constructor["'`]\s*\])\s*\??\.?\s*\(\s*(?:["'`]|\.\.\.)/],
  ["constructor.constructor", /(?:\.\s*constructor|\[\s*["'`]constructor["'`]\s*\])\s*(?:\??\.\s*constructor|\??\.?\s*\[\s*["'`]constructor["'`]\s*\])/],
  ["computed global property", /(?<![\w$.])(?:globalThis|window|self|global)\s*(?:\??\.)?\s*\[\s*(?!["'`][\w$]*["'`]\s*\])/],
  ["string timer", /\b(?:setTimeout|setInterval)\s*\??\.?\s*\(\s*(?:["'`]|`)/],
  ["dynamic import of a computed module", /\bimport\s*\(\s*(?!\s*["']|\s*`[^$`]*`\s*\))/],
  ["remote import", /\bimport\s*\(\s*["'`](?:https?:)?\/\//],
  ["remote static import", /(?:^|[;\s}])(?:import|export)\b[^;\n]*\bfrom\s*["'](?:https?:)?\/\//],
  ["importScripts", /\bimportScripts\s*\(/],
  ["remote script tag", /<script\b[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//i],
  ["inline script tag", /<script\b(?![^>]*\bsrc\s*=)[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i],
  // The manifest omits externally_connectable (an empty one only triggers a Chrome warning). Without the key no web
  // page can connect, and other extensions could reach only external listeners, so the build must have none.
  ["external messaging listener", /\bon(?:Message|Connect)External\b/],
];

export interface GuardHit { rule: string; excerpt: string }

export function scanCode(code: string): GuardHit[] {
  const folded = foldStringConcat(decodeEscapes(code));
  const hits: GuardHit[] = [];
  for (const [rule, re] of RULES) {
    const m = re.exec(folded);
    if (m) hits.push({ rule, excerpt: folded.slice(Math.max(0, m.index - 40), m.index + 60).replace(/\s+/g, " ") });
  }
  return hits;
}

const list = (v: string | undefined) => (v ?? "").trim().split(/\s+/).filter(Boolean);

/**
 * Every source extension pages may connect to: the wallet's own RPC / bundler policy (any https URL the user
 * configures, local bundler and dev hosts) and the reviewed WalletConnect relay and Verify hosts. Nothing else.
 */
export const CONNECT_SRC_ALLOWED: ReadonlySet<string> = new Set([
  "'self'", "https:", "http://127.0.0.1:*", "http://localhost:*",
  "wss://relay.walletconnect.com", "wss://relay.walletconnect.org", "https://relay.walletconnect.com", "https://relay.walletconnect.org",
  "https://verify.walletconnect.com", "https://verify.walletconnect.org",
]);

/**
 * No web page or other extension may message the wallet: externally_connectable must be absent (Chrome warns about an
 * empty one, and any match or id would open a channel). Paired with the "external messaging listener" code rule.
 */
export function checkManifestExternal(manifest: unknown): string[] {
  const m = manifest as Record<string, unknown> | null;
  if (!m || typeof m !== "object") return ["manifest is not an object"];
  return Object.hasOwn(m, "externally_connectable") ? ["externally_connectable must be omitted: no site or extension may connect"] : [];
}

/** Problems with an extension manifest's CSP. Empty when it is strict. */
export function checkManifestCsp(manifest: unknown): string[] {
  const problems: string[] = [];
  const csp = (manifest as { content_security_policy?: { extension_pages?: unknown; sandbox?: unknown } } | null)?.content_security_policy;
  const pages = csp?.extension_pages;
  if (typeof pages !== "string") return ["content_security_policy.extension_pages is missing"];
  const dirs = new Map<string, string[]>();
  for (const part of pages.split(";")) {
    const [name, ...vals] = part.trim().split(/\s+/);
    if (name) dirs.set(name.toLowerCase(), vals.map((x) => x.toLowerCase()));
  }
  const scriptSrc = dirs.get("script-src") ?? dirs.get("default-src");
  if (!scriptSrc || scriptSrc.length !== 1 || scriptSrc[0] !== "'self'") problems.push("script-src must be exactly 'self'");
  for (const d of ["script-src-elem", "script-src-attr", "worker-src"]) {
    const v = dirs.get(d);
    if (v && (v.length !== 1 || (v[0] !== "'self'" && v[0] !== "'none'"))) problems.push(d + " must be 'self' or 'none'");
  }
  const def = dirs.get("default-src");
  if (!dirs.has("script-src") && (!def || def.length !== 1 || def[0] !== "'none'")) problems.push("default-src must be 'none' when script-src is absent");
  void list;
  if ((dirs.get("object-src") ?? def ?? []).join(" ") !== "'none'") problems.push("object-src must be 'none'");
  if (/unsafe-eval|wasm-unsafe-eval|unsafe-inline|unsafe-hashes|\*/.test(pages.toLowerCase().replace(/https:|http:\/\/127\.0\.0\.1:\*|http:\/\/localhost:\*/g, ""))) problems.push("the CSP must not allow eval, inline code or wildcards");
  const connect = dirs.get("connect-src");
  if (connect) {
    const extra = connect.filter((x) => !CONNECT_SRC_ALLOWED.has(x));
    if (extra.length) problems.push("connect-src lists unreviewed sources: " + extra.join(" "));
  }
  if (typeof csp?.sandbox === "string" && /allow-scripts/.test(csp.sandbox) && !/'self'/.test(csp.sandbox)) problems.push("sandbox pages must not run scripts from elsewhere");
  return problems;
}
