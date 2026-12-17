// End-to-end check of website and WalletConnect connectivity in the built extension, in headless Edge/Chrome.
// Serves a local test page on 127.0.0.1, never spends (the fresh account holds no QMS) and never pairs with a real app.
// The passphrase is random per run, held only in memory, and never printed or written.
// Usage: node e2e/dapp-connect.mjs   (env: EXT_BROWSER=msedge|chrome|chromium or a browser executable path)
import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const here = fileURLToPath(new URL(".", import.meta.url));
const EXT = resolve(here, "../dist");
const TMP = mkdtempSync(join(tmpdir(), "qmsw-dapp-"));
const PASS = "dapp-" + randomBytes(12).toString("base64url") + "-Qz9";
const RECIPIENT = "0xF5965748F828CA5813a5296F70568310cB04702e";
const results = [];
const redact = (s) => String(s).split(PASS).join("<pass>");
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok }); console.log((ok ? "PASS " : "FAIL ") + name + (detail ? " — " + redact(detail) : "")); };

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>QMS dapp test</title></head><body><h1>dapp test</h1>
<script>
  window.__announced = [];
  window.__events = [];
  window.addEventListener("eip6963:announceProvider", (e) => window.__announced.push({ info: e.detail.info, same: e.detail.provider === window.qmsEthereum }));
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  window.__call = (method, params) => window.qmsEthereum.request({ method, params }).then((result) => ({ result }), (e) => ({ code: e.code, message: e.message }));
  window.__watch = () => {
    window.qmsEthereum.on("accountsChanged", (a) => window.__events.push({ name: "accountsChanged", data: a }));
    window.qmsEthereum.on("disconnect", (e) => window.__events.push({ name: "disconnect", code: e && e.code }));
  };
</script></body></html>`;
const server = createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(PAGE); });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const ORIGIN = "http://127.0.0.1:" + server.address().port;

function browserOptions() {
  const b = process.env.EXT_BROWSER ?? "chromium";
  if (b === "msedge" || b === "chrome" || b === "chromium") return { channel: b };
  return { executablePath: b };
}
const cspErrors = [];
const watchCsp = (p, where) => {
  p.on("console", (m) => { if (/Content Security Policy|Refused to (load|connect|execute|evaluate|apply)/i.test(m.text())) cspErrors.push(where + ": " + m.text().slice(0, 200)); });
  p.on("pageerror", (e) => { if (/Content Security Policy|EvalError/i.test(String(e))) cspErrors.push(where + ": " + String(e).slice(0, 200)); });
};

const ctx = await chromium.launchPersistentContext(join(TMP, "profile"), {
  ...browserOptions(), headless: true,
  args: ["--disable-extensions-except=" + EXT, "--load-extension=" + EXT, "--no-first-run", "--no-default-browser-check"],
});
let exitCode = 1;
try {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 20000 });
  const id = new URL(sw.url()).host;
  const url = (p) => "chrome-extension://" + id + "/" + p;
  const nextApproval = () => ctx.waitForEvent("page", { predicate: (p) => p.url().includes("popup.html?request="), timeout: 20000 });
  const tid = (p, t) => p.getByTestId(t);

  // ---- wallet with a backed-up account (marked done through the wallet's own page) ----
  const ob = await ctx.newPage();
  await ob.goto(url("onboarding.html"));
  const created = await ob.evaluate((pass) => chrome.runtime.sendMessage({ type: "createVault", passphrase: pass }), PASS);
  const backed = await ob.evaluate(() => chrome.runtime.sendMessage({ type: "confirmBackup" }));
  check("wallet created and unlocked", created?.ok === true && backed?.ok === true && backed.data.locked === false, created?.code ?? "");
  const address = (await ob.evaluate(() => chrome.runtime.sendMessage({ type: "getAccountView" }))).data.address;

  // ---- discovery ----
  const page = await ctx.newPage();
  await page.goto(ORIGIN + "/");
  await page.waitForFunction(() => window.__announced.length > 0, null, { timeout: 10000 }).catch(() => undefined);
  const disc = await page.evaluate(() => ({ announced: window.__announced, qms: typeof window.qmsEthereum?.request, eth: window.ethereum === window.qmsEthereum, chain: window.qmsEthereum?.chainId }));
  const info = disc.announced[0]?.info ?? {};
  check("EIP-6963 announces QMS Wallet", info.rdns === "finance.qms.wallet" && info.name === "QMS Wallet" && /^data:image\/svg\+xml/.test(info.icon ?? "") && /^[0-9a-f-]{36}$/.test(info.uuid ?? "") && disc.announced[0]?.same === true, JSON.stringify({ rdns: info.rdns, name: info.name, n: disc.announced.length }));
  check("window.qmsEthereum is injected (and window.ethereum when no other wallet)", disc.qms === "function" && disc.eth === true && disc.chain === "0x4c18");
  await page.evaluate(() => window.__watch());

  const call = (method, params) => page.evaluate(([m, p]) => window.__call(m, p), [method, params]);
  check("eth_accounts is [] before connect", JSON.stringify((await call("eth_accounts")).result) === "[]");
  check("eth_chainId is 0x4c18", (await call("eth_chainId")).result === "0x4c18");
  check("net_version is 19480", (await call("net_version")).result === "19480");
  const ps = await call("personal_sign", ["0x68656c6c6f", address]);
  check("personal_sign is rejected with 4200", ps.code === 4200, ps.message);
  const td = await call("eth_signTypedData_v4", [address, "{}"]);
  check("eth_signTypedData_v4 is rejected with 4200", td.code === 4200);
  const sw2 = await call("wallet_switchEthereumChain", [{ chainId: "0x1" }]);
  check("switching to another chain is rejected with 4902", sw2.code === 4902);
  const notConn = await call("eth_sendTransaction", [{ to: RECIPIENT, value: "0x1" }]);
  check("eth_sendTransaction before connect is refused with 4100", notConn.code === 4100);

  // ---- connect: explicit approval ----
  let approval = nextApproval();
  const connecting = page.evaluate(() => window.__call("eth_requestAccounts"));
  let pop = await approval;
  watchCsp(pop, "approval");
  await tid(pop, "dapp-connect").waitFor({ timeout: 15000 });
  const shown = await tid(pop, "dapp-origin").innerText();
  check("connect approval shows the browser-verified origin", shown === ORIGIN, shown);
  await pop.waitForTimeout(800);
  check("no auto-approve: still waiting before the click", JSON.stringify((await call("eth_accounts")).result) === "[]");
  await tid(pop, "dapp-approve").click();
  const conn = await connecting;
  check("eth_requestAccounts resolves only after Approve", conn.result?.[0]?.toLowerCase() === address.toLowerCase(), JSON.stringify(conn));
  check("eth_accounts returns the account after connect", (await call("eth_accounts")).result?.[0]?.toLowerCase() === address.toLowerCase());

  // ---- eth_sendTransaction: approval window, safety checks, Reject = 4001 ----
  approval = nextApproval();
  const sending = page.evaluate(([to]) => window.__call("eth_sendTransaction", [{ to, value: "0xe8d4a51000", data: "0xa9059cbb" }]), [RECIPIENT]);
  pop = await approval;
  watchCsp(pop, "tx-approval");
  await tid(pop, "dapp-tx").waitFor({ timeout: 15000 });
  const txOrigin = await tid(pop, "dapp-origin").innerText();
  const toText = await tid(pop, "dapp-tx-to").innerText();
  check("transaction approval shows origin, recipient and contract-call warning", txOrigin === ORIGIN && toText.replace(/\s/g, "").toLowerCase().includes(RECIPIENT.slice(2, 10).toLowerCase()) && (await tid(pop, "dapp-calldata").count()) === 1, txOrigin);
  await pop.waitForFunction(() => !document.querySelector('[data-testid="dapp-checking"]'), null, { timeout: 60000 }).catch(() => undefined);
  const sendBtn = tid(pop, "dapp-send");
  const blocked = (await sendBtn.count()) === 0 || (await sendBtn.isDisabled());
  const why = (await tid(pop, "funds-problem").count()) ? "funds" : (await tid(pop, "dapp-error").count()) ? (await tid(pop, "dapp-error").getAttribute("data-code")) + ": " + (await tid(pop, "dapp-error").innerText()) : "ack";
  check("safety checks block signing (empty account: no funds, or a refusal)", blocked, why);
  await tid(pop, "dapp-reject").click();
  const rej = await sending;
  check("Reject answers 4001", rej.code === 4001, rej.message);

  approval = nextApproval();
  const closing = page.evaluate(([to]) => window.__call("eth_sendTransaction", [{ to, value: "0x1" }]), [RECIPIENT]);
  pop = await approval;
  await tid(pop, "dapp-tx").waitFor({ timeout: 15000 });
  await pop.close();
  const closed = await closing;
  check("closing the approval window answers 4001", closed.code === 4001, closed.message);

  // ---- connected sites + WalletConnect UI ----
  const popup = await ctx.newPage();
  watchCsp(popup, "popup");
  await popup.setViewportSize({ width: 360, height: 600 });
  await popup.goto(url("popup.html"));
  await tid(popup, "tab-settings").click();
  await tid(popup, "open-sites").click();
  await tid(popup, "sites-screen").waitFor();
  const rows = await tid(popup, "site-row").allInnerTexts();
  check("Connected sites lists the site with its expiry", rows.length === 1 && rows[0].includes(ORIGIN) && /expires/i.test(rows[0]), rows.join(" | "));
  await tid(popup, "wc-section").waitFor();
  await tid(popup, "wc-uri").fill("wc:not-a-link");
  const bad = (await tid(popup, "wc-uri-error").count()) === 1 && (await tid(popup, "wc-pair").isDisabled());
  await tid(popup, "wc-uri").fill("wc:" + "a".repeat(64) + "@2?relay-protocol=irn&symKey=" + "b".repeat(64));
  const good = (await tid(popup, "wc-uri-error").count()) === 0 && !(await tid(popup, "wc-pair").isDisabled());
  check("WalletConnect link input validates wc: links", bad && good);
  await tid(popup, "wc-uri").fill("");
  check("no WalletConnect sessions yet", (await tid(popup, "wc-empty").count()) === 1);

  await tid(popup, "site-disconnect").click();
  await page.waitForFunction(() => window.__events.some((e) => e.name === "disconnect"), null, { timeout: 10000 }).catch(() => undefined);
  const events = await page.evaluate(() => window.__events);
  const lastAcc = events.filter((e) => e.name === "accountsChanged").at(-1);
  check("disconnect emits accountsChanged [] and disconnect", JSON.stringify(lastAcc?.data) === "[]" && events.some((e) => e.name === "disconnect" && e.code === 4900), JSON.stringify(events));
  check("eth_accounts is [] after disconnect", JSON.stringify((await call("eth_accounts")).result) === "[]");
  check("sites list is empty after disconnect", await tid(popup, "sites-empty").waitFor({ timeout: 10000 }).then(() => true, () => false));

  // ---- WalletConnect SDK loads under the strict CSP, then a pairing reaches the relay through the offscreen page ----
  const wcPage = await ctx.newPage();
  watchCsp(wcPage, "offscreen");
  await wcPage.goto(url("offscreen.html"));
  const wcState = await wcPage.waitForFunction(() => document.documentElement.dataset.wc, null, { timeout: 30000 }).then((h) => h.jsonValue(), () => "timeout");
  check("WalletConnect SDK starts in the offscreen page", wcState === "ready", String(wcState));
  await wcPage.close();
  // A well-formed link for a topic no app uses: the relay accepts the subscription and nothing else happens.
  await tid(popup, "wc-uri").fill("wc:" + randomBytes(32).toString("hex") + "@2?relay-protocol=irn&symKey=" + randomBytes(32).toString("hex") + "&expiryTimestamp=" + (Math.floor(Date.now() / 1000) + 300));
  await tid(popup, "wc-pair").click();
  const paired = await popup.waitForFunction(() => !document.querySelector('[data-testid="wc-pair"] .spin, [data-testid="wc-pair"][aria-busy="true"]') && (document.querySelector('[data-testid="wc-uri"]')?.value === "" || document.querySelector('[data-testid="sites-error"]')), null, { timeout: 45000 }).then(() => true, () => false);
  const pairErr = (await tid(popup, "sites-error").count()) ? await tid(popup, "sites-error").innerText() : "";
  check("pairing goes through the offscreen page to the WalletConnect relay", paired && !pairErr, pairErr);
  await popup.waitForTimeout(1500);
  const violations = await popup.evaluate(async () => {
    const out = [];
    document.addEventListener("securitypolicyviolation", (e) => out.push(e.blockedURI));
    await new Promise((r) => setTimeout(r, 300));
    return out;
  });
  check("zero CSP errors in the popup, approval windows and offscreen page", cspErrors.length === 0 && violations.length === 0, cspErrors.slice(0, 3).join(" | "));
  await wcPage.close();

  const failed = results.filter((r) => !r.ok);
  console.log("\n" + (results.length - failed.length) + "/" + results.length + " checks passed");
  exitCode = failed.length ? 1 : 0;
} catch (e) {
  console.log("FAIL unexpected error — " + redact(e?.stack ?? e));
} finally {
  await ctx.close().catch(() => undefined);
  server.close();
  rmSync(TMP, { recursive: true, force: true });
  process.exit(exitCode);
}
