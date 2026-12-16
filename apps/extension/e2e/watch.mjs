// R-01 end-to-end: the security watch against a FAKE chain served by Playwright request interception (no testnet writes).
// Passphrases are random per run, held only in memory, never printed or written.
// Usage: node e2e/watch.mjs   (env: EXT_BROWSER=msedge|chrome|chromium)
import { chromium } from "playwright-core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";

const here = fileURLToPath(new URL(".", import.meta.url));
const EXT = resolve(here, "../dist");
const require = createRequire(resolve(here, "../../../packages/wallet-core/package.json"));
const { toFunctionSelector } = require("viem");
const TMP = mkdtempSync(join(tmpdir(), "qmsw-watch-"));
const PASS = "Ew-" + randomBytes(14).toString("base64url") + "-71-Qz";
const BACKUP = "Bk-" + randomBytes(14).toString("base64url") + "-19-Vt";
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok }); console.log((ok ? "PASS " : "FAIL ") + name + (detail ? " — " + String(detail).split(PASS).join("<pass>") : "")); };

// ---- fake chain ----
const sel = Object.fromEntries(["keyEpoch()", "lmsRoot()", "lmsI()", "leavesUsed()", "pendingKeyRotation()", "gasCostCapGwei()", "remainingToday()", "spentToday()", "dailyLimit()", "isAllowlisted(address)", "getNonce(address,uint192)"].map((s) => [s, toFunctionSelector(s)]));
const word = (v) => BigInt(v).toString(16).padStart(64, "0");
const fake = { root: "0".repeat(64), on: false, deployed: false, epoch: 0, leavesUsed: 0, usedLeaves: new Set(), pending: null, time: Math.floor(Date.now() / 1000) };
const calls = [];
function ethCall(to, data) {
  calls.push(data.slice(0, 10) + " " + to.slice(0, 10));
  const s = data.slice(0, 10);
  if (s === sel["getNonce(address,uint192)"]) {
    const key = BigInt("0x" + data.slice(10 + 64, 10 + 128));
    const epoch = Number(key >> 32n), q = Number(key & 0xffffffffn);
    const used = epoch === fake.epoch && fake.usedLeaves.has(q);
    return "0x" + word(key << 64n) .slice(0, 48) + word(used ? 1 : 0).slice(0, 16);
  }
  switch (s) {
    case sel["keyEpoch()"]: return "0x" + word(fake.epoch);
    case sel["lmsRoot()"]: return "0x" + fake.root;
    case sel["lmsI()"]: return "0x" + "0".repeat(64);
    case sel["leavesUsed()"]: return "0x" + word(fake.leavesUsed);
    case sel["pendingKeyRotation()"]: return fake.pending ? "0x" + fake.pending.I.padEnd(64, "0") + fake.pending.root.padStart(64, "0") + word(fake.pending.executeAfter) : "0x" + "0".repeat(192);
    case sel["gasCostCapGwei()"]: return "0x" + word(10_000_000);
    case sel["dailyLimit()"]: return "0x" + word(10n ** 17n);
    case sel["remainingToday()"]: return "0x" + word(10n ** 17n);
    case sel["spentToday()"]: return "0x" + word(0);
    case sel["isAllowlisted(address)"]: return "0x" + word(0);
    default: unknown.push(s); return "0x";
  }
}
const unknown = [];
function answer(req) {
  const reply = (r) => ({ jsonrpc: "2.0", id: r.id, result: (() => {
    switch (r.method) {
      case "eth_chainId": return "0x4c18";
      case "eth_getCode": return fake.deployed ? "0x60006000" : "0x";
      case "eth_getBalance": return "0x" + (10n ** 18n).toString(16);
      case "eth_gasPrice": return "0x5f5e100";
      case "eth_blockNumber": return "0x10";
      case "eth_getBlockByNumber": return { number: "0x10", hash: "0x" + "1".repeat(64), timestamp: "0x" + fake.time.toString(16) };
      case "eth_getLogs": return [];
      case "eth_getStorageAt": calls.push("storage"); return "0x" + "0".repeat(64);
      case "eth_call": return ethCall(r.params[0].to, r.params[0].data ?? r.params[0].input ?? "0x");
      default: return "0x";
    }
  })() });
  return Array.isArray(req) ? req.map(reply) : reply(req);
}

const b = process.env.EXT_BROWSER ?? "chromium";
const launch = () => chromium.launchPersistentContext(join(TMP, "profile"), {
  ...(["msedge", "chrome", "chromium"].includes(b) ? { channel: b } : { executablePath: b }),
  headless: true, acceptDownloads: true,
  args: ["--disable-extensions-except=" + EXT, "--load-extension=" + EXT, "--no-first-run"],
});
let hits = 0; const log = [];
let ctx = await launch();
const wire = async () => ctx.addInitScript(() => { const w = console.warn; console.warn = (...a) => { try { (globalThis.__wl ??= []).push(a.map(String).join(" ")); } catch {} w(...a); }; });
const wireRoute = async () => ctx.route((u) => u.hostname === "rpc.testnet.qms.finance", async (route) => {
  hits += 1;
  if (!fake.on) return route.continue();
  log.push((route.request().postData() ?? "").slice(0, 1500));
  
  let body = {};
  try { body = JSON.parse(route.request().postData() ?? "{}"); } catch { /* ignore */ }
  await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer(body)) });
});
const logs = [];
await wireRoute();
await wire();
const getSw = async () => { let [s] = ctx.serviceWorkers(); if (!s) s = await ctx.waitForEvent("serviceworker", { timeout: 20000 }); return s; };
let sw = await getSw();

ctx.on("weberror", (e) => logs.push("ERR " + e.error().message.slice(0, 300)));
await sw.evaluate(() => { globalThis.__wl = []; for (const k of ["warn", "error"]) { const o = console[k]; console[k] = (...a) => { globalThis.__wl.push(a.map((x) => String(x?.stack ?? x)).join(" ")); o(...a); }; } });
const id = new URL(sw.url()).host;
const url = (p) => "chrome-extension://" + id + "/" + p;
const tid = (p, t) => p.getByTestId(t);
const send = (p, m) => p.evaluate((x) => chrome.runtime.sendMessage(x), m);

try {
  const ob = await ctx.newPage();
  await ob.goto(url("onboarding.html"));
  await tid(ob, "start-create").waitFor({ timeout: 15000 }).catch(async () => { console.log("ob url", ob.url(), (await ob.content()).slice(0, 600), JSON.stringify(await sw.evaluate(() => globalThis.__wl ?? "none"))); throw new Error("no start"); });
  await tid(ob, "start-create").click();
  await tid(ob, "create-pass").fill(PASS);
  await tid(ob, "create-confirm").fill(PASS);
  await tid(ob, "create-submit").click();
  await tid(ob, "backup").waitFor({ timeout: 60000 }).catch(async () => { console.log("create stuck:", (await ob.locator("body").innerText()).slice(-400), JSON.stringify(await sw.evaluate(() => globalThis.__wl ?? "none")), log.slice(-3).join(" | ")); throw new Error("create stuck"); });
  await tid(ob, "backup-pass").fill(BACKUP);
  await tid(ob, "backup-confirm").fill(BACKUP);
  const [dl] = await Promise.all([ob.waitForEvent("download", { timeout: 60000 }), tid(ob, "backup-download").click()]);
  await dl.path();
  await tid(ob, "ack-offline").check();
  await tid(ob, "ack-remember").check();
  await tid(ob, "backup-finish").click();
  await tid(ob, "done").waitFor();

  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 360, height: 640 });
  await pop.goto(url("popup.html"));
  await tid(pop, "balance").waitFor({ timeout: 30000 });
  const perms = await pop.evaluate(async () => (await chrome.permissions.getAll()).permissions);
  check("manifest adds only alarms and notifications", perms.includes("alarms") && perms.includes("notifications") && perms.every((p) => ["storage", "alarms", "notifications"].includes(p)), perms.join(","));
  const alarm = await pop.evaluate(() => chrome.alarms.get("qms-security-watch"));
  check("periodic watch alarm scheduled every 5 min", alarm?.periodInMinutes === 5, JSON.stringify(alarm ?? null));

  fake.on = true;
  // The fake account reports the wallet's own key root (read from the core's leaf-record key names), as the real contract does.
  const keys = await pop.evaluate(async () => Object.keys(await chrome.storage.local.get(null)));
  fake.root = (keys.map((k) => /^core:qms-pq\/leaf\/([0-9a-f]{64})\//.exec(k)?.[1]).find(Boolean)) ?? fake.root;
  check("fake chain knows the wallet key root", fake.root !== "0".repeat(64));
  // Undeployed: nothing to alert.
  let w = (await send(pop, { type: "checkSecurity" })).data;
  check("undeployed account raises no alert", w.alerts.length === 0);

  // Deployed, baseline.
  fake.deployed = true;
  await send(pop, { type: "checkSecurity" });
  w = (await send(pop, { type: "checkSecurity" })).data;
  check("deployed account with no changes raises no alert", w.alerts.length === 0, JSON.stringify(w.alerts));
  check("fake chain served the RPC reads", hits > 0, hits + " requests");

  // Foreign proposal.
  fake.pending = { I: "b".repeat(32), root: "c".repeat(64), executeAfter: fake.time + 47 * 3600 };
  const fr = await send(pop, { type: "checkSecurity" });
  await tid(pop, "alert-foreign").waitFor({ timeout: 15000 });
  const txt = await tid(pop, "alert-foreign").innerText();
  check("foreign proposal alert shown with time left", /can activate in \d+ h/.test(txt), txt.slice(-60));
  check("cancel action offered", await tid(pop, "alert-cancel").isVisible());
  const notes = await sw.evaluate(() => chrome.notifications.getAll());
  check("browser notification raised for the foreign proposal", Object.keys(notes).some((k) => k.includes("foreign-rotation")), Object.keys(notes).join(","));

  // Locked: still watched from the in-memory snapshot.
  fake.pending = null;
  await send(pop, { type: "checkSecurity" });
  await send(pop, { type: "lock" });
  fake.pending = { I: "d".repeat(32), root: "e".repeat(64), executeAfter: fake.time + 40 * 3600 };
  await sw.evaluate(() => chrome.alarms.create("qms-security-watch", { when: Date.now() + 100 }));
  await pop.waitForTimeout(100);
  // Drive the alarm path directly through the same check the alarm runs.
  await send(pop, { type: "checkSecurity" });
  await pop.reload();
  await tid(pop, "unlock-pass").waitFor();
  const lockedAlert = await tid(pop, "alert-foreign").waitFor({ timeout: 15000 }).then(() => true, () => false);
  check("locked wallet shows the foreign-proposal alert found in the background", lockedAlert);
  const sess = await pop.evaluate(async () => JSON.stringify(await chrome.storage.session.get(null)));
  const local = await pop.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));
  check("watch snapshot kept in session storage", sess.includes("watchSnapshot"));
  const disk = await pop.evaluate(async () => (await chrome.storage.local.get("ext:watchPersist"))["ext:watchPersist"] ?? null);
  const diskText = JSON.stringify(disk ?? null);
  check("R5: label-free restart copy on disk (addresses, never labels)", !!disk && disk.accounts?.length === 1 && !diskText.includes("Main") && !/"label":"[^"]/.test(diskText) && disk.accounts[0].address?.startsWith("0x"), diskText.slice(0, 120));
  check("R5: disk copy holds no passphrases", !diskText.includes(PASS) && !diskText.includes(BACKUP));
  await tid(pop, "unlock-pass").fill(PASS);
  await tid(pop, "unlock").click();
  await tid(pop, "balance").waitFor({ timeout: 30000 });

  // Leaf burn.
  fake.pending = null;
  await send(pop, { type: "checkSecurity" });
  fake.leavesUsed = 30;
  for (let q = 0; q < 30; q++) fake.usedLeaves.add(q);
  await send(pop, { type: "checkSecurity" });
  const burn = await tid(pop, "alert-burn").waitFor({ timeout: 15000 }).then(() => true, () => false);
  check("leaf-burn alert when chain usage outruns this device", burn);
  const notes2 = await sw.evaluate(() => chrome.notifications.getAll());
  check("browser notification raised for the leaf burn", Object.keys(notes2).some((k) => k.includes("leaf-burn")), Object.keys(notes2).join(","));
  if (burn) {
    await tid(pop, "alert-dismiss").click();
    await pop.waitForTimeout(800);
    check("burn alert can be dismissed", (await tid(pop, "alert-burn").count()) === 0);
  }

  // v2_2 half-pending: recorded during validation, delay not started (executeAfter 0, root non-zero).
  fake.pending = { I: "f".repeat(32), root: "9".repeat(64), executeAfter: 0 };
  const hp = await send(pop, { type: "checkSecurity" });
  const shown = await tid(pop, "alert-foreign").waitFor({ timeout: 15000 }).then(() => true, () => false);
  const htxt = shown ? await tid(pop, "alert-foreign").innerText() : "";
  check("half-pending foreign proposal (executeAfter 0) is alerted", shown && hp.data.alerts.some((x) => x.kind === "foreign-rotation" && x.executeAfter === 0), htxt.slice(-90));
  check("half-pending alert explains the delay has not started and offers cancel", /delay has not started/.test(htxt) && (await tid(pop, "alert-cancel").isVisible()));
  fake.pending = null;
  await send(pop, { type: "checkSecurity" });
  await tid(pop, "alert-foreign").waitFor({ state: "detached", timeout: 12000 }).catch(() => {});
  check("half-pending alert clears once the proposal is gone", (await tid(pop, "alert-foreign").count()) === 0);

  // R5: the locked watch survives a browser restart.
  fake.pending = null;
  await send(pop, { type: "checkSecurity" });
  await send(pop, { type: "lock" });
  await ctx.close();
  ctx = await launch();
  await wireRoute();
  await wire();
  sw = await getSw();
  const sess2 = await sw.evaluate(async () => JSON.stringify(await chrome.storage.session.get(null)));
  check("R5: session storage is empty after the browser restart", !sess2.includes("watchSnapshot"));
  const pop2 = await ctx.newPage();
  await pop2.setViewportSize({ width: 360, height: 640 });
  await pop2.goto(url("popup.html"));
  await tid(pop2, "unlock-pass").waitFor({ timeout: 30000 });
  const st2 = await send(pop2, { type: "getState" });
  check("R5: wallet is locked after the restart", st2?.data?.locked === true, JSON.stringify(st2 ?? null).slice(0, 120));
  fake.pending = { I: "a".repeat(32), root: "7".repeat(64), executeAfter: fake.time + 30 * 3600 };
  await sw.evaluate(() => chrome.alarms.create("qms-security-watch", { when: Date.now() + 100 }));
  let notes3 = {};
  for (let i = 0; i < 40; i++) {
    notes3 = await sw.evaluate(() => chrome.notifications.getAll());
    if (Object.keys(notes3).some((k) => k.includes("foreign-rotation"))) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  check("R5: fast alarm after the restart raises a notification for a foreign proposal while locked", Object.keys(notes3).some((k) => k.includes("foreign-rotation")), Object.keys(notes3).join(","));
  const badge = await sw.evaluate(async () => chrome.action.getBadgeText({}));
  check("R5: toolbar badge shows the alert after the restart", badge === "!", JSON.stringify(badge));
  const shown2 = await tid(pop2, "alert-foreign").waitFor({ timeout: 15000 }).then(() => true, () => false);
  check("R5: locked popup shows the alert found after the restart", shown2);
  const sess3 = await pop2.evaluate(async () => JSON.stringify(await chrome.storage.session.get(null)));
  check("R5: watch rebuilt in session storage from the disk copy", sess3.includes("watchSnapshot"));
} catch (e) {
  check("watch e2e completed", false, String(e?.message ?? e).split("\n")[0]);
}
await ctx.close();
try { rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { /* temp */ }
const failed = results.filter((r) => !r.ok).length;
console.log("\n" + (results.length - failed) + "/" + results.length + " checks passed");
process.exit(failed ? 1 : 0);
