// End-to-end check of the built extension against the mock core, in headless Chromium/Edge.
// Usage: node e2e/run.mjs   (env: EXT_BROWSER=msedge|chrome|chromium or a browser executable path)
import { chromium } from "playwright-core";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { webcrypto as wc } from "node:crypto";
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

const here = fileURLToPath(new URL(".", import.meta.url));
const EXT = resolve(here, "../dist");
const SHOTS = resolve(here, "../../../docs/extension");
mkdirSync(SHOTS, { recursive: true });
const TMP = mkdtempSync(join(tmpdir(), "qmsw-e2e-"));
const PASS = "violet-Harbor-58-glacier-Mint";
const BACKUP_PASS = "Copper-otter-91-nebula-Sail";
const RECIPIENT = "0xF5965748F828CA5813a5296F70568310cB04702e";
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); console.log((ok ? "PASS " : "FAIL ") + name + (detail ? " — " + detail : "")); };
let n = 0;
const shot = async (page, name) => { n += 1; const f = join(SHOTS, String(n).padStart(2, "0") + "-" + name + ".png"); await page.waitForTimeout(450); await page.screenshot({ path: f }); };

function browserOptions() {
  const b = process.env.EXT_BROWSER ?? "chromium";
  if (b === "msedge" || b === "chrome" || b === "chromium") return { channel: b };
  return { executablePath: b };
}

async function launch(dir) {
  const ctx = await chromium.launchPersistentContext(dir, {
    ...browserOptions(),
    headless: true,
    acceptDownloads: true,
    args: ["--disable-extensions-except=" + EXT, "--load-extension=" + EXT, "--no-first-run", "--no-default-browser-check"],
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 20000 });
  const id = new URL(sw.url()).host;
  return { ctx, id, url: (p) => "chrome-extension://" + id + "/" + p };
}

async function popupPage(ctx, url) {
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 360, height: 600 });
  await p.goto(url("popup.html"));
  return p;
}
async function fullPage(ctx, url, hash = "") {
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 1280, height: 900 });
  await p.goto(url("onboarding.html") + hash);
  return p;
}
const tid = (p, id) => p.getByTestId(id);
const send = (page, msg) => page.evaluate((m) => chrome.runtime.sendMessage(m), msg);

// Builds a backup in the mock format (PBKDF2-SHA256 + AES-256-GCM) with a nearly exhausted key.
async function craftBackup(pass, used) {
  const enc = new TextEncoder();
  const b64 = (u) => Buffer.from(u).toString("base64");
  const salt = wc.getRandomValues(new Uint8Array(16)), iv = wc.getRandomValues(new Uint8Array(12));
  const lower = "8a3f0c2e9b7d41f6a5c3e2d1b0a9f8e7d6c5b4a3";
  const h = bytesToHex(keccak_256(utf8ToBytes(lower)));
  const address = "0x" + [...lower].map((c, i) => (parseInt(h[i], 16) >= 8 ? c.toUpperCase() : c)).join("");
  const data = { v: 1, accounts: [{ id: "a1b2c3d4e5f60718", label: "Main", address, used, total: 1024, epoch: 0 }] };
  const base = await wc.subtle.importKey("raw", enc.encode(pass), "PBKDF2", false, ["deriveKey"]);
  const key = await wc.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 310000 }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const ct = new Uint8Array(await wc.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(data))));
  return JSON.stringify({ format: "qms-pq-wallet-backup", version: 1, createdAt: new Date().toISOString(), v: 1, kdf: "PBKDF2-SHA256", iterations: 310000, salt: b64(salt), iv: b64(iv), ct: b64(ct) });
}

const t0 = Date.now();
const A = await launch(join(TMP, "profile-a"));
try {
  const auto = A.ctx.pages().some((p) => p.url().includes("onboarding.html")) || (await A.ctx.waitForEvent("page", { timeout: 5000 }).then((p) => p.url().includes("onboarding.html"), () => false));
  check("onboarding tab opens on install", auto);

  // ---- onboarding: create ----
  const ob = await fullPage(A.ctx, A.url);
  await tid(ob, "welcome").waitFor();
  await shot(ob, "onboarding-welcome");
  await tid(ob, "start-create").click();
  await tid(ob, "create-pass").fill("password1234");
  await shot(ob, "onboarding-create-weak");
  check("weak passphrase blocks create", await tid(ob, "create-submit").isDisabled());
  await tid(ob, "create-pass").fill(PASS);
  await tid(ob, "create-confirm").fill(PASS);
  await shot(ob, "onboarding-create-strong");
  await tid(ob, "create-submit").click();
  await tid(ob, "backup").waitFor({ timeout: 20000 });
  await shot(ob, "onboarding-backup-required");

  // ---- popup before backup ----
  const pop = await popupPage(A.ctx, A.url);
  await tid(pop, "balance").getByText("QMS").waitFor({ timeout: 15000 });
  await shot(pop, "popup-home-backup-required");
  await tid(pop, "go-send").click();
  await tid(pop, "send-gate").waitFor();
  await shot(pop, "popup-send-gated");
  const rv = await send(pop, { type: "reviewSend", to: RECIPIENT, amount: "0.001" });
  const bypass = await send(pop, { type: "send", reviewId: rv.data.reviewId });
  check("background refuses send before backup", bypass.ok === false && bypass.code === "BACKUP_REQUIRED", bypass.code);

  // ---- security probes ----
  const bad = await pop.evaluate(async () => {
    const msgs = [{ type: "nope" }, { type: "unlock" }, { type: "getState", extra: 1 }, { type: "reviewSend", to: "0x12", amount: "1" }, { type: "updateSettings", rpcUrl: "javascript:alert(1)" }, "getState", null];
    const out = [];
    for (const m of msgs) out.push((await chrome.runtime.sendMessage(m))?.code);
    return out;
  });
  check("malformed messages rejected", bad.every((c) => c === "BAD_REQUEST"), bad.join(","));
  const csp = await pop.evaluate(async () => {
    // DevTools evaluation is exempt from CSP, so probe with code the page itself schedules.
    const violations = [];
    document.addEventListener("securitypolicyviolation", (ev) => violations.push(ev.blockedURI + ":" + ev.effectiveDirective));
    window.__timer = false;
    setTimeout("window.__timer = true", 0);
    await new Promise((r) => setTimeout(r, 150));
    const evalResult = window.__timer ? "allowed" : "blocked";
    const fnResult = violations.some((v) => v.startsWith("eval")) ? "reported" : "not-reported";
    window.__inline = false;
    const s = document.createElement("script"); s.textContent = "window.__inline = true"; document.body.appendChild(s);
    const remote = await new Promise((r) => { const x = document.createElement("script"); x.src = "https://cdn.jsdelivr.net/npm/react@18/umd/react.production.min.js"; x.onload = () => r("loaded"); x.onerror = () => r("blocked"); document.body.appendChild(x); });
    return { evalResult, fnResult, inline: window.__inline, remote };
  });
  check("CSP blocks string eval, inline and remote scripts", csp.evalResult === "blocked" && csp.fnResult === "reported" && csp.inline === false && csp.remote === "blocked", JSON.stringify(csp));
  const perms = await pop.evaluate(async () => ({ all: await chrome.permissions.getAll(), rpc: await chrome.permissions.contains({ origins: ["https://rpc.testnet.qms.finance/*"] }), bundler: await chrome.permissions.contains({ origins: ["http://127.0.0.1:4337/*"] }), other: await chrome.permissions.contains({ origins: ["https://example.com/*"] }) }));
  check("permissions are storage + RPC/bundler hosts only", perms.all.permissions.join() === "storage" && perms.rpc && perms.bundler && !perms.other, JSON.stringify(perms.all));
  const web = await A.ctx.newPage();
  await web.setContent("<p>web page</p>");
  const exposed = await web.evaluate(() => ({ runtime: typeof globalThis.chrome?.runtime?.sendMessage, eth: typeof globalThis.ethereum, qms: Object.keys(window).filter((k) => /qms|ethereum|wallet/i.test(k)) }));
  check("nothing exposed to web pages (no injected provider)", exposed.runtime === "undefined" && exposed.eth === "undefined" && exposed.qms.length === 0, JSON.stringify(exposed));
  await web.close();
  const storageDump = await pop.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));
  check("passphrase never stored", !storageDump.includes(PASS) && !storageDump.includes("violet"));
  const vault = JSON.parse(storageDump)["core:vault"] ?? {};
  check("vault stored encrypted only", vault.kdf === "PBKDF2-SHA256" && typeof vault.ct === "string" && !storageDump.includes('"accounts"'), Object.keys(JSON.parse(storageDump)).join(","));

  // ---- backup ----
  await tid(ob, "backup-pass").fill(BACKUP_PASS);
  await tid(ob, "backup-confirm").fill(BACKUP_PASS);
  const [dl] = await Promise.all([ob.waitForEvent("download"), tid(ob, "backup-download").click()]);
  const backupPath = join(TMP, "backup.json");
  await dl.saveAs(backupPath);
  const backupText = readFileSync(backupPath, "utf8");
  const bj = JSON.parse(backupText);
  check("backup file is encrypted", bj.format === "qms-pq-wallet-backup" && bj.kdf === "PBKDF2-SHA256" && !backupText.includes("Account 1") && !backupText.includes(BACKUP_PASS), dl.suggestedFilename());
  await shot(ob, "onboarding-backup-downloaded");
  check("finish requires both acknowledgements", await tid(ob, "backup-finish").isDisabled());
  await tid(ob, "ack-offline").check();
  await tid(ob, "ack-remember").check();
  await tid(ob, "backup-finish").click();
  await tid(ob, "done").waitFor();
  await shot(ob, "onboarding-done");

  // ---- popup: home / receive ----
  await pop.reload();
  await tid(pop, "balance").getByText("QMS").waitFor({ timeout: 15000 });
  await shot(pop, "popup-home");
  const firstAddress = (await send(pop, { type: "getAccountView" })).data.address;
  await tid(pop, "go-receive").click();
  await tid(pop, "qr").waitFor();
  await shot(pop, "popup-receive");
  await A.ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "chrome-extension://" + A.id }).catch(() => undefined);
  await tid(pop, "qr").getByTestId("copy").click();
  await tid(pop, "toast").waitFor();
  await shot(pop, "popup-copied-autoclear");
  const toastText = await tid(pop, "toast").innerText();
  const clip = await pop.evaluate(() => navigator.clipboard.readText()).catch(() => null);
  check("copy shows auto-clear notice", toastText.includes("clears in 30s"), clip ? "clipboard holds address" : "clipboard read not permitted in headless");
  await tid(pop, "toast").waitFor({ state: "detached", timeout: 5000 });

  // ---- send ----
  await tid(pop, "tab-home").click();
  await tid(pop, "go-send").click();
  await tid(pop, "send-to").fill("0xF5965748F828CA5813a5296F70568310cB04702E");
  await tid(pop, "send-amount").fill("0.001");
  await tid(pop, "to-error").waitFor();
  await shot(pop, "popup-send-bad-checksum");
  check("bad checksum rejected in UI", (await tid(pop, "review").isDisabled()) && (await tid(pop, "to-error").innerText()).includes("Checksum"));
  await tid(pop, "send-to").fill(RECIPIENT);
  await shot(pop, "popup-send");
  await tid(pop, "review").click();
  await tid(pop, "review-amount").waitFor();
  check("new recipient warning shown", await tid(pop, "ack-new").isVisible());
  check("confirm disabled until address verified", await tid(pop, "confirm-send").isDisabled());
  await shot(pop, "popup-review-new-recipient");
  await tid(pop, "ack-new").locator("input").check();
  await tid(pop, "confirm-send").click();
  await tid(pop, "sent-title").waitFor({ timeout: 20000 });
  await shot(pop, "popup-sent");
  const replay = await send(pop, { type: "send", reviewId: "0".repeat(32) });
  check("unknown/used review id refused", replay.code === "REVIEW_EXPIRED", replay.code);

  await tid(pop, "tab-activity").click();
  await tid(pop, "activity-list").locator("li").first().waitFor();
  const href = await tid(pop, "activity-list").locator("a").first().getAttribute("href");
  check("activity links to qmsscan", /^https:\/\/testnet\.qmsscan\.io\/tx\/0x[0-9a-f]{64}$/.test(href ?? ""), href ?? "");
  await shot(pop, "popup-activity");

  await tid(pop, "tab-home").click();
  await tid(pop, "go-send").click();
  await tid(pop, "send-to").fill(RECIPIENT);
  await tid(pop, "send-amount").fill("0.002");
  await tid(pop, "review").click();
  await tid(pop, "review-amount").waitFor();
  check("known recipient: no new-recipient warning", (await tid(pop, "ack-new").count()) === 0);
  await tid(pop, "tab-home").click();
  const leafText = await tid(pop, "leaf-card").innerText();
  check("leaf meter counts the send", leafText.includes("1023 remaining"), leafText.replace(/\s+/g, " ").slice(0, 80));

  // ---- accounts ----
  await tid(pop, "tab-accounts").click();
  await tid(pop, "add-account").click();
  await tid(pop, "new-account-label").fill("Savings");
  await tid(pop, "create-account").click();
  await tid(pop, "accounts").getByText("Savings").waitFor();
  check("new account marks the backup out of date", (await send(pop, { type: "getState" })).data.backupStale === true);
  await tid(pop, "rename-0").click();
  await tid(pop, "rename-input").fill("Main");
  await tid(pop, "rename-input").press("Enter");
  await tid(pop, "accounts").getByText("Main").waitFor();
  await shot(pop, "popup-accounts");
  await tid(pop, "switch-0").click();
  await pop.waitForTimeout(400);
  check("switch account", (await tid(pop, "account-pill").innerText()).includes("Main"));

  // ---- rotation, backup, settings ----
  await tid(pop, "tab-home").click();
  await pop.getByRole("button", { name: "Key rotation" }).click();
  await tid(pop, "rotation-plan").waitFor();
  await shot(pop, "popup-rotation");
  await tid(pop, "tab-home").click();
  await pop.getByText("Backup out of date").waitFor();
  await shot(pop, "popup-home-backup-stale");
  await tid(pop, "go-backup").click();
  await tid(pop, "backup-status").waitFor();
  await shot(pop, "popup-backup");
  await tid(pop, "tab-settings").click();
  await tid(pop, "autolock").waitFor();
  await pop.waitForTimeout(300);
  await shot(pop, "popup-settings");
  await tid(pop, "bundler-url").fill("http://evil.example:4337");
  await pop.getByRole("button", { name: "Save network" }).click();
  await tid(pop, "settings-error").waitFor();
  check("non-local http bundler refused", (await tid(pop, "settings-error").innerText()).includes("https"));
  await tid(pop, "bundler-url").fill("http://127.0.0.1:4337");
  await tid(pop, "autolock-1").click();
  await pop.waitForTimeout(500);
  check("auto-lock set to 1 minute", (await send(pop, { type: "getSettings" })).data.autoLockMinutes === 1);

  // ---- lock / unlock ----
  await tid(pop, "lock-now").click();
  await tid(pop, "unlock-pass").waitFor();
  await shot(pop, "popup-unlock");
  await tid(pop, "unlock-pass").fill("not-my-passphrase-0");
  await tid(pop, "unlock").click();
  await tid(pop, "unlock-error").waitFor();
  await shot(pop, "popup-unlock-error");
  await tid(pop, "unlock-pass").fill(PASS);
  await tid(pop, "unlock").click();
  await tid(pop, "balance").getByText("QMS").waitFor({ timeout: 15000 });
  check("unlock with passphrase", true);

  // ---- auto-lock ----
  const idleStart = Date.now();
  await tid(pop, "unlock-pass").waitFor({ timeout: 90000 });
  const idleSecs = Math.round((Date.now() - idleStart) / 1000);
  check("auto-locks after 1 minute idle", idleSecs >= 55 && idleSecs <= 75, idleSecs + "s");
  await shot(pop, "popup-auto-locked");
  const lockedCall = await send(pop, { type: "getAccountView" });
  check("locked background refuses account access", lockedCall.code === "LOCKED", lockedCall.code);

  const ob2 = await fullPage(A.ctx, A.url, "#restore");
  await tid(ob2, "restore").waitFor();
  await shot(ob2, "onboarding-restore-replace-warning");
  await A.ctx.close();

  // ---- fresh browser: restore ----
  const B = await launch(join(TMP, "profile-b"));
  const rb = await fullPage(B.ctx, B.url, "#restore");
  await tid(rb, "restore").waitFor();
  await tid(rb, "restore-file").setInputFiles(backupPath);
  await tid(rb, "restore-pass").fill("wrong-backup-pass-77");
  await tid(rb, "restore-submit").click();
  await tid(rb, "restore-error").waitFor({ timeout: 20000 });
  check("wrong backup passphrase rejected", (await tid(rb, "restore-error").innerText()).includes("Wrong passphrase"));
  await tid(rb, "restore-pass").fill(BACKUP_PASS);
  await shot(rb, "onboarding-restore");
  await tid(rb, "restore-submit").click();
  await tid(rb, "done").waitFor({ timeout: 20000 });
  const pb = await popupPage(B.ctx, B.url);
  await tid(pb, "balance").getByText("QMS").waitFor({ timeout: 15000 });
  const accts = await send(pb, { type: "listAccounts" });
  check("restore brings back the backed-up account with the same address", accts.ok && accts.data.length === 1 && accts.data[0].address === firstAddress, accts.data?.map((a) => a.label).join(", "));
  const state = await send(pb, { type: "getState" });
  check("restored wallet counts as backed up", state.data.backupDone === true);

  writeFileSync(join(TMP, "low.json"), await craftBackup(BACKUP_PASS, 931));
  const rr = await fullPage(B.ctx, B.url, "#restore");
  await tid(rr, "restore").waitFor();
  await rr.getByText("I understand").click();
  await tid(rr, "restore-file").setInputFiles(join(TMP, "low.json"));
  await tid(rr, "restore-pass").fill(BACKUP_PASS);
  await tid(rr, "restore-submit").click();
  await tid(rr, "done").waitFor({ timeout: 20000 });
  await pb.reload();
  await tid(pb, "unlock-pass").waitFor({ timeout: 5000 }).then(async () => { await tid(pb, "unlock-pass").fill(BACKUP_PASS); await tid(pb, "unlock").click(); }, () => undefined);
  await tid(pb, "rotate-cta").waitFor({ timeout: 15000 });
  await shot(pb, "popup-home-rotation-warning");
  await tid(pb, "rotate-cta").click();
  await tid(pb, "rotate").click();
  await tid(pb, "rotate-confirm").click();
  await pb.getByText("New key active").waitFor({ timeout: 20000 });
  await shot(pb, "popup-rotation-done");
  check("rotation resets the key", (await tid(pb, "rotation-plan").innerText()).includes("1024"));
  await B.ctx.close();
} catch (e) {
  check("e2e run completed", false, String(e?.message ?? e).split("\n")[0]);
  await A.ctx.close().catch(() => undefined);
}

const failed = results.filter((r) => !r.ok);
writeFileSync(join(SHOTS, "e2e-results.json"), JSON.stringify({ browser: process.env.EXT_BROWSER ?? "chromium", seconds: Math.round((Date.now() - t0) / 1000), passed: results.length - failed.length, failed: failed.length, results }, null, 2));
console.log("\n" + (results.length - failed.length) + "/" + results.length + " checks passed in " + Math.round((Date.now() - t0) / 1000) + "s");
rmSync(TMP, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
