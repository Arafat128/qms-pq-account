// End-to-end check of the built extension against the REAL wallet core, in headless Chromium/Edge.
// Reads the live QMS testnet RPC and the local bundler but never spends: the fresh account holds no QMS.
// Passwords and the recovery phrase are random per run, held only in memory, and never printed or written.
// Usage: node e2e/run.mjs   (env: EXT_BROWSER=msedge|chrome|chromium or a browser executable path)
import { chromium } from "playwright-core";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const here = fileURLToPath(new URL(".", import.meta.url));
const EXT = resolve(here, "../dist");
const SHOTS = resolve(here, "../../../docs/extension");
mkdirSync(SHOTS, { recursive: true });
const TMP = mkdtempSync(join(tmpdir(), "qmsw-e2e-"));
const WORDS = ["amber", "basalt", "cedar", "delta", "ember", "fjord", "garnet", "harbor", "indigo", "juniper", "kelp", "lumen", "maple", "nectar", "onyx", "prism", "quartz", "raven", "sierra", "tundra"];
const randomPass = () => { const b = randomBytes(8); return [...b.subarray(0, 5)].map((x) => WORDS[x % WORDS.length]).join("-") + "-" + b.readUInt16BE(5) + "-" + randomBytes(6).toString("base64url"); };
const PASS = randomPass();
const NEW_PASS = randomPass();
let PHRASE = "\u0000no-phrase-yet";
let PHRASE_WORDS = [];
const RECIPIENT = "0xF5965748F828CA5813a5296F70568310cB04702e";
const results = [];
const redact = (s) => String(s).split(PASS).join("<pass>").split(NEW_PASS).join("<new-pass>").split(PHRASE).join("<phrase>");
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail: redact(detail) }); console.log((ok ? "PASS " : "FAIL ") + name + (detail ? " — " + redact(detail) : "")); };
let n = 0;
const shot = async (page, name) => { n += 1; await page.waitForTimeout(450); await page.screenshot({ path: join(SHOTS, String(n).padStart(2, "0") + "-" + name + ".png") }); };

function browserOptions() {
  const b = process.env.EXT_BROWSER ?? "chromium";
  if (b === "msedge" || b === "chrome" || b === "chromium") return { channel: b };
  return { executablePath: b };
}
async function launch(dir) {
  const ctx = await chromium.launchPersistentContext(dir, {
    ...browserOptions(), headless: true, acceptDownloads: true,
    args: ["--disable-extensions-except=" + EXT, "--load-extension=" + EXT, "--no-first-run", "--no-default-browser-check"],
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 20000 });
  const id = new URL(sw.url()).host;
  return { ctx, id, url: (p) => "chrome-extension://" + id + "/" + p };
}
async function popupPage(ctx, url) { const p = await ctx.newPage(); await p.setViewportSize({ width: 360, height: 600 }); await p.goto(url("popup.html")); return p; }
async function fullPage(ctx, url, hash = "") { const p = await ctx.newPage(); await p.setViewportSize({ width: 1280, height: 900 }); await p.goto(url("onboarding.html") + hash); return p; }
const tid = (p, id) => p.getByTestId(id);
const send = (page, msg) => page.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const dump = (page) => page.evaluate(async () => chrome.storage.local.get(null));
const leafUsed = async (page) => (await send(page, { type: "getAccountView" })).data?.leaf?.used;

const t0 = Date.now();
const A = await launch(join(TMP, "profile-a"));
try {
  const auto = A.ctx.pages().some((p) => p.url().includes("onboarding.html")) || (await A.ctx.waitForEvent("page", { timeout: 5000 }).then((p) => p.url().includes("onboarding.html"), () => false));
  check("onboarding tab opens on install", auto);

  // ---- create (real Argon2id in the MV3 service worker) ----
  const ob = await fullPage(A.ctx, A.url);
  await tid(ob, "welcome").waitFor();
  await shot(ob, "onboarding-welcome");
  await tid(ob, "start-create").click();
  await tid(ob, "create-pass").fill("password");
  check("weak password blocks create", await tid(ob, "create-submit").isDisabled());
  await tid(ob, "create-pass").fill(PASS);
  await tid(ob, "create-confirm").fill(PASS);
  await shot(ob, "onboarding-create-strong");
  const kdfStart = Date.now();
  await tid(ob, "create-submit").click();
  const sawProgress = await tid(ob, "kdf-progress").waitFor({ timeout: 4000 }).then(() => true, () => false);
  await tid(ob, "backup").waitFor({ timeout: 60000 });
  check("Argon2id vault creation reports progress", sawProgress, Math.round((Date.now() - kdfStart) / 100) / 10 + "s incl. key generation");
  await shot(ob, "onboarding-backup-required");

  const pop = await popupPage(A.ctx, A.url);
  await tid(pop, "balance").getByText("QMS").waitFor({ timeout: 30000 });
  await shot(pop, "popup-home-backup-required");
  const view0 = (await send(pop, { type: "getAccountView" })).data;
  const firstAddress = view0.address;
  check("real core account: checksummed address, fresh key", /^0x[0-9a-fA-F]{40}$/.test(firstAddress) && view0.leaf.used === 0 && view0.leaf.remaining === 1008, firstAddress + " used=" + view0.leaf.used + ", remaining=" + view0.leaf.remaining);
  check("daily limit shown with today's remainder", (await tid(pop, "limit-left").innerText()).includes("QMS"));
  await tid(pop, "go-send").click();
  await tid(pop, "send-gate").waitFor();
  const rv0 = await send(pop, { type: "reviewSend", to: RECIPIENT, amount: "0.001" });
  const bypass = rv0.ok ? await send(pop, { type: "send", reviewId: rv0.data.reviewId }) : rv0;
  check("background refuses send before backup", bypass.ok === false && bypass.code === "BACKUP_REQUIRED", bypass.code);

  // ---- security probes ----
  const bad = await pop.evaluate(async () => {
    const msgs = [{ type: "nope" }, { type: "unlock" }, { type: "getState", extra: 1 }, { type: "reviewSend", to: "0x12", amount: "1" }, { type: "updateSettings", rpcUrl: "javascript:alert(1)" }, { type: "importBackup", blob: "{}", passphrase: "x", replace: true }, "getState", null];
    const out = [];
    for (const m of msgs) out.push((await chrome.runtime.sendMessage(m))?.code);
    return out;
  });
  check("malformed messages rejected", bad.every((c) => c === "BAD_REQUEST"), bad.join(","));
  const csp = await pop.evaluate(async () => {
    const violations = [];
    document.addEventListener("securitypolicyviolation", (ev) => violations.push(ev.blockedURI + ":" + ev.effectiveDirective));
    window.__timer = false;
    setTimeout("window.__timer = true", 0);
    await new Promise((r) => setTimeout(r, 150));
    window.__inline = false;
    const s = document.createElement("script"); s.textContent = "window.__inline = true"; document.body.appendChild(s);
    const remote = await new Promise((r) => { const x = document.createElement("script"); x.src = "https://cdn.jsdelivr.net/npm/react@18/umd/react.production.min.js"; x.onload = () => r("loaded"); x.onerror = () => r("blocked"); document.body.appendChild(x); });
    let wasm = "blocked";
    try { await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])); wasm = "allowed"; } catch { /* expected */ }
    return { evalResult: window.__timer ? "allowed" : "blocked", inline: window.__inline, remote, wasm, reported: violations.length > 0 };
  });
  check("CSP blocks eval, wasm, inline and remote scripts", csp.evalResult === "blocked" && csp.inline === false && csp.remote === "blocked" && csp.wasm === "blocked", JSON.stringify(csp));
  const manifest = await pop.evaluate(() => chrome.runtime.getManifest());
  check("manifest CSP has no wasm-unsafe-eval or unsafe-eval", !/unsafe-eval/.test(JSON.stringify(manifest.content_security_policy ?? {})));
  const perms = await pop.evaluate(async () => ({ all: await chrome.permissions.getAll(), other: await chrome.permissions.contains({ origins: ["https://example.com/*"] }) }));
  check("permissions are storage, alarms, notifications, offscreen + RPC/bundler hosts only", [...perms.all.permissions].sort().join() === "alarms,notifications,offscreen,storage" && !perms.other, JSON.stringify(perms.all));
  const web = await A.ctx.newPage();
  await web.setContent("<p>web page</p>");
  const exposed = await web.evaluate(() => ({ runtime: typeof globalThis.chrome?.runtime?.sendMessage, eth: typeof globalThis.ethereum, qms: Object.keys(window).filter((k) => /qms|ethereum|wallet/i.test(k)) }));
  check("nothing exposed to a non-https page (no provider, no extension messaging)", exposed.runtime === "undefined" && exposed.eth === "undefined" && exposed.qms.length === 0, JSON.stringify(exposed));
  await web.close();
  const store0 = await dump(pop);
  const raw0 = JSON.stringify(store0);
  check("password never stored", !raw0.includes(PASS));
  const vault = JSON.parse(store0["core:qms-pq/vault"] ?? "{}");
  check("vault is an Argon2id (64 MiB) AES-GCM envelope", vault.format === "qms-pq-vault" && vault.kdf?.alg === "argon2id" && vault.kdf?.m >= 65536 && typeof vault.data === "object", Object.keys(store0).join(","));

  // ---- 12-word recovery phrase, 3-word check, backup ----
  await tid(ob, "phrase-create").click();
  await tid(ob, "phrase-grid").waitFor({ timeout: 30000 });
  PHRASE_WORDS = (await tid(ob, "phrase-word").allInnerTexts()).map((w) => w.trim());
  PHRASE = PHRASE_WORDS.join(" ");
  check("recovery phrase is 12 BIP-39 words", PHRASE_WORDS.length === 12 && PHRASE_WORDS.every((w) => /^[a-z]{3,8}$/.test(w)), PHRASE_WORDS.length + " words");
  check("continue needs the written-down confirmation", await tid(ob, "phrase-continue").isDisabled());
  await tid(ob, "phrase-wrote").check();
  await tid(ob, "phrase-continue").click();
  await tid(ob, "phrase-quiz").waitFor();
  const asked = [];
  for (let i = 1; i <= 12; i++) if (await tid(ob, "quiz-" + i).count()) asked.push(i);
  check("3-word check asks for 3 of the 12 words", asked.length === 3, asked.join(","));
  for (const i of asked) await tid(ob, "quiz-" + i).fill(PHRASE_WORDS[i - 1]);
  await tid(ob, "quiz-" + asked[0]).fill(PHRASE_WORDS[asked[0] - 1] === "zoo" ? "abandon" : "zoo");
  await tid(ob, "quiz-submit").click();
  check("a wrong word fails the 3-word check", await tid(ob, "quiz-error").isVisible());
  await shot(ob, "onboarding-phrase-check");
  await tid(ob, "quiz-" + asked[0]).fill(" " + PHRASE_WORDS[asked[0] - 1].toUpperCase() + " ");
  await tid(ob, "quiz-submit").click();
  await tid(ob, "backup-download").waitFor({ timeout: 10000 });
  check("recovery phrase never stored in plaintext", !JSON.stringify(await dump(pop)).includes(PHRASE) && !JSON.stringify(await dump(pop)).includes(PHRASE_WORDS.slice(0, 3).join(" ")));
  const [dl] = await Promise.all([ob.waitForEvent("download", { timeout: 60000 }), tid(ob, "backup-download").click()]);
  const backupPath = join(TMP, "backup.json");
  await dl.saveAs(backupPath);
  const backupText = readFileSync(backupPath, "utf8");
  const bj = JSON.parse(backupText);
  check("backup file is an encrypted Argon2id envelope", bj.format === "qms-pq-backup" && bj.kdf?.alg === "argon2id" && !backupText.includes(PHRASE) && !backupText.includes(PASS) && !backupText.toLowerCase().includes(firstAddress.slice(2).toLowerCase()) && !backupText.includes("Main"), dl.suggestedFilename());
  await shot(ob, "onboarding-backup-downloaded");
  check("finish requires both acknowledgements", await tid(ob, "backup-finish").isDisabled());
  await tid(ob, "ack-offline").check();
  await tid(ob, "ack-remember").check();
  await tid(ob, "backup-finish").click();
  await tid(ob, "done").waitFor();
  await shot(ob, "onboarding-done");

  // ---- home / receive ----
  await pop.reload();
  await tid(pop, "balance").getByText("QMS").waitFor({ timeout: 30000 });
  await shot(pop, "popup-home");
  await tid(pop, "go-receive").click();
  await tid(pop, "qr").waitFor();
  check("receive shows the core's address", (await pop.content()).includes(firstAddress));
  await shot(pop, "popup-receive");

  // ---- send: unfunded account cannot fake a send ----
  await tid(pop, "tab-home").click();
  await tid(pop, "go-send").click();
  await tid(pop, "send-to").fill("0xF5965748F828CA5813a5296F70568310cB04702E");
  await tid(pop, "send-amount").fill("0.001");
  await tid(pop, "to-error").waitFor();
  check("bad checksum rejected in UI", (await tid(pop, "review").isDisabled()) && (await tid(pop, "to-error").innerText()).includes("Checksum"));
  await tid(pop, "send-to").fill(RECIPIENT);
  await shot(pop, "popup-send");
  await tid(pop, "review").click();
  const outcome = await Promise.race([
    tid(pop, "review-amount").waitFor({ timeout: 60000 }).then(() => "review"),
    tid(pop, "send-error").waitFor({ timeout: 60000 }).then(() => "error"),
  ]);
  if (outcome === "review") {
    await shot(pop, "popup-review-unfunded");
    const deployNote = await pop.getByText("First send deploys your account").isVisible();
    const insufficient = await pop.getByText("Insufficient balance").isVisible();
    check("review: real estimate, deploy note, unfunded blocks confirm", deployNote && insufficient && (await tid(pop, "confirm-send").isDisabled()), "deploy=" + deployNote + " insufficient=" + insufficient);
    check("review shows daily limit left today", (await tid(pop, "review-limit").innerText()).includes("QMS"));
  } else {
    const txt = await tid(pop, "send-error").innerText();
    await shot(pop, "popup-send-unfunded");
    check("unfunded send refused with a funds error", /enough QMS|balance|fund/i.test(txt), txt);
  }
  const rv1 = await send(pop, { type: "reviewSend", to: RECIPIENT, amount: "0.001" });
  const forced = rv1.ok ? await send(pop, { type: "send", reviewId: rv1.data.reviewId }) : rv1;
  check("background never reports a send without chain funds", forced.ok === false, forced.code);
  check("no leaf burned by a refused send", (await leafUsed(pop)) === 0);
  const replay = await send(pop, { type: "send", reviewId: "0".repeat(32) });
  check("unknown review id refused", replay.code === "REVIEW_EXPIRED", replay.code);

  // ---- rotation needs a deployed account ----
  await tid(pop, "tab-home").click();
  await tid(pop, "open-rotation").click();
  await tid(pop, "rotation-plan").waitFor();
  check("rotation UI: undeployed account cannot rotate", (await tid(pop, "rotate").isDisabled()) && (await pop.getByText("Account not deployed yet").isVisible()));
  await shot(pop, "popup-rotation-undeployed");
  const rot = await send(pop, { type: "executeRotation" });
  check("background refuses rotation of an undeployed account", rot.ok === false, rot.code);

  // ---- accounts ----
  await tid(pop, "tab-accounts").click();
  await tid(pop, "add-account").click();
  await tid(pop, "new-account-label").fill("Savings");
  await tid(pop, "new-account-limit").fill("0.05");
  await tid(pop, "create-account").click();
  await tid(pop, "accounts").getByText("Savings").waitFor({ timeout: 30000 });
  const accts = (await send(pop, { type: "listAccounts" })).data;
  check("second account: own address and chosen daily limit", accts.length === 2 && accts[1].address !== firstAddress);
  check("new account marks the backup out of date", (await send(pop, { type: "getState" })).data.backupStale === true);
  await tid(pop, "rename-1").click();
  await tid(pop, "rename-input").fill("Vault two");
  await tid(pop, "rename-input").press("Enter");
  await tid(pop, "accounts").getByText("Vault two").waitFor();
  await shot(pop, "popup-accounts");
  await send(pop, { type: "checkSecurity" });
  const all1 = await dump(pop);
  const { "ext:watchPersist": persisted, ...rest1 } = all1;
  const rawRest = JSON.stringify(rest1);
  const rawAll = JSON.stringify(all1);
  // R5: with "keep watching after a restart" on (default) the restart copy holds account addresses, nothing else private.
  const addrLeaks = [firstAddress, accts[1].address].flatMap((a) => [a, a.toLowerCase(), a.slice(2).toLowerCase()]).filter((s) => rawRest.includes(s));
  const otherLeaks = ["Vault two", "Savings", "Main", RECIPIENT, RECIPIENT.toLowerCase(), RECIPIENT.slice(2).toLowerCase(), PASS, PHRASE].filter((s) => rawAll.includes(s));
  check("QMS-05: no addresses in plaintext storage outside the restart copy; no labels, recipients, passwords or recovery phrase anywhere", addrLeaks.length + otherLeaks.length === 0, addrLeaks.length + otherLeaks.length + " leaks");
  const pText = JSON.stringify(persisted ?? null);
  check("R5: restart copy holds account addresses only, with no labels, recipients, amounts or secrets", !!persisted && [firstAddress, accts[1].address].every((a) => pText.toLowerCase().includes(a.slice(2).toLowerCase())) && !/label/i.test(pText) && Object.keys(persisted).sort().join(",") === "accounts,checkedAt,foreignSeen,notified,state,v", pText.slice(0, 160));

  // ---- WalletConnect: Connect from the main screen ----
  const pc = await popupPage(A.ctx, A.url);
  await tid(pc, "balance").getByText("QMS").waitFor({ timeout: 30000 });
  await tid(pc, "go-connect").click();
  await tid(pc, "connect-screen").waitFor();
  await tid(pc, "wc-uri").fill("https://example.org/not-a-link");
  const wcBad = await tid(pc, "wc-uri-error").isVisible() && await tid(pc, "wc-pair").isDisabled();
  const wcLink = "wc:" + "a".repeat(64) + "@2?relay-protocol=irn&symKey=" + "b".repeat(64);
  await tid(pc, "wc-uri").fill("https://app.example/wc?uri=" + encodeURIComponent(wcLink));
  const wcOk = await tid(pc, "wc-uri-ok").isVisible() && !(await tid(pc, "wc-pair").isDisabled());
  check("Connect screen from Home: wc: paste box checks the link (plain, encoded or uri=) before Connect", wcBad && wcOk && await tid(pc, "wc-empty").isVisible());
  await tid(pc, "wc-uri").fill("");
  await shot(pc, "popup-connect");
  await pc.close();

  // ---- QMS-04: adding a backup is blocked while this wallet's backup is stale ----
  const ob2 = await fullPage(A.ctx, A.url, "#restore");
  await tid(ob2, "restore").waitFor();
  await tid(ob2, "restore-file").setInputFiles(backupPath);
  await tid(ob2, "restore-pass").fill(PHRASE);
  await tid(ob2, "restore-ack").check();
  check("merge UI blocked with a stale backup", (await ob2.getByText("Back up this wallet first").isVisible()) && (await tid(ob2, "restore-submit").isDisabled()));
  await shot(ob2, "onboarding-merge-blocked");
  const forcedMerge = await send(pop, { type: "importBackup", blob: backupText, phrase: PHRASE, merge: true });
  check("background refuses merge while the backup is stale", forcedMerge.code === "MERGE_BLOCKED", forcedMerge.code);
  await ob2.close();

  // ---- settings, lock / unlock, auto-lock ----
  await tid(pop, "tab-settings").click();
  await tid(pop, "autolock").waitFor();
  await tid(pop, "advanced-settings-toggle").click();
  await tid(pop, "bundler-url").fill("http://evil.example:4337");
  await pop.getByRole("button", { name: "Save network" }).click();
  await tid(pop, "settings-error").waitFor();
  check("non-local http bundler refused", (await tid(pop, "settings-error").innerText()).includes("https"));
  await tid(pop, "bundler-url").fill("http://127.0.0.1:4337");
  await shot(pop, "popup-settings");
  await tid(pop, "autolock-1").click();
  await pop.waitForTimeout(500);
  check("auto-lock set to 1 minute", (await send(pop, { type: "getSettings" })).data.autoLockMinutes === 1);
  await tid(pop, "lock-now").click();
  await tid(pop, "unlock-pass").waitFor();
  await tid(pop, "unlock-pass").fill(randomPass());
  await tid(pop, "unlock").click();
  await tid(pop, "unlock-error").waitFor({ timeout: 30000 });
  await shot(pop, "popup-unlock-error");
  await tid(pop, "unlock-pass").fill(PASS);
  await tid(pop, "unlock").click();
  await tid(pop, "balance").getByText("QMS").waitFor({ timeout: 30000 });
  check("unlock with password (Argon2id)", true);
  const idleStart = Date.now();
  await tid(pop, "unlock-pass").waitFor({ timeout: 90000 });
  const idleSecs = Math.round((Date.now() - idleStart) / 1000);
  check("auto-locks after 1 minute idle", idleSecs >= 55 && idleSecs <= 75, idleSecs + "s");
  const lockedCall = await send(pop, { type: "getAccountView" });
  check("locked background refuses account access", lockedCall.code === "LOCKED", lockedCall.code);
  await A.ctx.close();

  // ---- fresh browser: restore ----
  const B = await launch(join(TMP, "profile-b"));
  const rb = await fullPage(B.ctx, B.url, "#restore");
  await tid(rb, "restore").waitFor();
  await tid(rb, "restore-file").setInputFiles(backupPath);
  const wrongPhrase = [...PHRASE_WORDS.slice(1), PHRASE_WORDS[0]].join(" ");
  await tid(rb, "restore-pass").fill(wrongPhrase === PHRASE ? randomPass() : wrongPhrase);
  check("restore needs a new password for this device", await tid(rb, "restore-submit").isDisabled());
  await tid(rb, "restore-new-pass").fill(NEW_PASS);
  await tid(rb, "restore-new-confirm").fill(NEW_PASS);
  check("restore requires the one-device acknowledgement", await tid(rb, "restore-submit").isDisabled());
  await tid(rb, "restore-ack").check();
  await tid(rb, "restore-submit").click();
  await tid(rb, "restore-error").waitFor({ timeout: 60000 });
  check("wrong recovery phrase rejected", /Wrong recovery phrase/i.test(await tid(rb, "restore-error").innerText()));
  await tid(rb, "restore-pass").fill(PHRASE);
  await shot(rb, "onboarding-restore");
  await tid(rb, "restore-submit").click();
  const restoreOutcome = await Promise.race([
    tid(rb, "done").waitFor({ timeout: 120000 }).then(() => "done"),
    rb.waitForFunction(() => { const e = document.querySelector('[data-testid="restore-error"]'); return e && !/Wrong recovery phrase/.test(e.textContent ?? "") ? e.textContent : null; }, null, { timeout: 120000 }).then((h) => h.jsonValue()),
  ]);
  if (restoreOutcome !== "done") { await shot(rb, "restore-failed"); throw new Error("restore failed: " + restoreOutcome); }
  const pb = await popupPage(B.ctx, B.url);
  await tid(pb, "balance").getByText("QMS").waitFor({ timeout: 30000 });
  const restored = await send(pb, { type: "listAccounts" });
  check("restore brings back the backed-up account with the same address", restored.ok && restored.data.length === 1 && restored.data[0].address === firstAddress, String(restored.data?.length));
  const used = await leafUsed(pb);
  check("restored copy starts past the margin with a random skip", used >= 16 && used < 16 + 128 + 1, "used=" + used);
  const stB = (await send(pb, { type: "getState" })).data;
  check("restored wallet counts as backed up and flags the one-device rule", stB.backupDone === true && !!stB.restoredDevice);
  await shot(pb, "popup-home-restored");
  await send(pb, { type: "lock" });
  const oldPass = await send(pb, { type: "unlock", password: PASS });
  const phraseUnlock = await send(pb, { type: "unlock", password: PHRASE });
  const newPass = await send(pb, { type: "unlock", password: NEW_PASS });
  check("restored device unlocks with its new password only (not the old one, not the phrase)", !oldPass.ok && !phraseUnlock.ok && newPass.ok, [oldPass.code, phraseUnlock.code, newPass.ok].join(","));
  await B.ctx.close();
} catch (e) {
  check("e2e run completed", false, String(e?.message ?? e).split("\n")[0]);
  await A.ctx.close().catch(() => undefined);
}

const failed = results.filter((r) => !r.ok);
writeFileSync(join(SHOTS, "e2e-results.json"), JSON.stringify({ core: "real", browser: process.env.EXT_BROWSER ?? "chromium", seconds: Math.round((Date.now() - t0) / 1000), passed: results.length - failed.length, failed: failed.length, results }, null, 2));
console.log("\n" + (results.length - failed.length) + "/" + results.length + " checks passed in " + Math.round((Date.now() - t0) / 1000) + "s");
try { rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { console.log("note: temp profile left for the OS to clean"); }
process.exit(failed.length ? 1 : 0);
