// Live run of the built extension against QMS Testnet 2 (v2_2 factory) and the local bundler, in Edge.
// Creates a fresh wallet, waits for funding (done outside this script), deploys it with one small first send,
// checks the security watch stays quiet and saves real screenshots. Passphrases are random and never printed;
// they are saved only to the local live folder (outside the repo) so the testnet wallet stays recoverable.
// Usage: node e2e/live.mjs <live-folder> <recipient> <amount>
// Resume: node e2e/live.mjs --resume [--dry] <live-folder> <recipient> <amount>
//   Reuses the saved wallet, Edge profile and funding in the run folder (outside the repo). Passphrases are read from
//   that folder's secrets.json only and never logged. Creation and funding are skipped; the run continues from the
//   first send. --dry stops on the home screen after unlock and signs nothing.
//   A failed resume check, an already deployed account or an already used leaf stops the run before anything is sent;
//   --force continues past a deployed account or used leaf (never past a failed address check or a detected rollback).
//   The run folder must be outside the repository. secrets.json is restricted to the current user. A run marker kept
//   next to the run folder (not inside it) detects a profile restored from an older copy.
import { chromium } from "playwright-core";
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import {
  aclIsOwnerOnly, anchorBaseDir, anchorOf, anchorPath, assertRunFolderOutsideRepo, icaclsArgs, nextMarker, parseSid, realPath, resumeDecision, rollbackCheck,
} from "./liveGuards.mjs";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const here = fileURLToPath(new URL(".", import.meta.url));
const EXT = resolve(here, "../dist");
const SHOTS = resolve(here, "../../../docs/extension/real");
const argv = process.argv.slice(2);
const RESUME = argv.includes("--resume");
const FORCE = argv.includes("--force");
const DRY = argv.includes("--dry");
const [LIVE, RECIPIENT, AMOUNT] = argv.filter((a) => !a.startsWith("--"));
if (!LIVE || !/^0x[0-9a-fA-F]{40}$/.test(RECIPIENT ?? "") || !AMOUNT) throw new Error("usage: node e2e/live.mjs [--resume [--dry]] <live-folder> <recipient> <amount>");
if (DRY && !RESUME) throw new Error("--dry only applies to --resume");
const REPO = resolve(here, "../../..");
assertRunFolderOutsideRepo(LIVE, REPO);
// Resolve links/junctions first, so the marker sits next to the real run folder.
const LIVE_REAL = realPath(LIVE);
const MARKER = join(dirname(LIVE_REAL), basename(LIVE_REAL) + ".run-marker.json");
// The anchor lives in a per-user folder, keyed by the run folder's real path: copying the run folder's parent (folder +
// marker) does not copy it, so a marker restored together with an older run folder no longer matches the anchor.
const ANCHOR = anchorPath(LIVE, anchorBaseDir(process.env, process.platform, homedir()));
mkdirSync(SHOTS, { recursive: true });
mkdirSync(LIVE, { recursive: true, mode: 0o700 });

let cachedSid = null;
function currentUserSid() {
  if (!cachedSid) cachedSid = parseSid(execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }));
  return cachedSid;
}
/** C-01: owner-only access. POSIX mode 0600/0700, plus icacls on Windows (modes are not enforced there). */
function restrictToCurrentUser(path, dir = false) {
  try { chmodSync(path, dir ? 0o700 : 0o600); } catch { /* not supported */ }
  if (process.platform === "win32") {
    const sid = currentUserSid();
    execFileSync("icacls", icaclsArgs(path, sid, dir), { stdio: "ignore" });
    const acl = execFileSync("icacls", [path], { encoding: "utf8" });
    const user = execFileSync("whoami", [], { encoding: "utf8" }).trim();
    const res = aclIsOwnerOnly(acl, path, [user, "*" + sid, "NT AUTHORITY\\SYSTEM", "BUILTIN\\Administrators"]);
    if (!res.ok) throw new Error("could not restrict " + (dir ? "the run folder" : "a run file") + " to the current user");
  }
}
restrictToCurrentUser(LIVE, true);
const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const readMarker = () => readJson(MARKER);
const readAnchor = () => readJson(ANCHOR);
// The anchor is written first: a crash between the two writes leaves the marker behind the anchor, which fails closed.
const updateMarker = (patch) => {
  const prev = readMarker();
  const next = nextMarker(prev, { ...patch, anchorId: prev?.anchorId ?? readAnchor()?.anchorId ?? randomUUID() });
  mkdirSync(dirname(ANCHOR), { recursive: true, mode: 0o700 });
  writeFileSync(ANCHOR, JSON.stringify(anchorOf(next), null, 2), { mode: 0o600 });
  writeFileSync(MARKER, JSON.stringify(next, null, 2));
};
const RPC = "https://rpc.testnet.qms.finance";
const WORDS = ["amber", "basalt", "cedar", "delta", "ember", "fjord", "garnet", "harbor", "indigo", "juniper", "kelp", "lumen", "maple", "nectar", "onyx", "prism", "quartz", "raven", "sierra", "tundra"];
const randomPass = () => { const b = randomBytes(8); return [...b.subarray(0, 5)].map((x) => WORDS[x % WORDS.length]).join("-") + "-" + b.readUInt16BE(5) + "-" + randomBytes(6).toString("base64url"); };
let PASS = randomPass(), BACKUP_PASS = randomPass();
let savedAddress = null;
if (RESUME) {
  for (const f of ["secrets.json", "address.txt", "profile"]) if (!existsSync(join(LIVE, f))) throw new Error("resume: the run folder is missing its saved wallet data");
  const saved = JSON.parse(readFileSync(join(LIVE, "secrets.json"), "utf8"));
  if (typeof saved.passphrase !== "string" || !saved.passphrase) throw new Error("resume: no saved passphrase in the run folder");
  PASS = saved.passphrase; BACKUP_PASS = typeof saved.backupPassphrase === "string" ? saved.backupPassphrase : "";
  savedAddress = readFileSync(join(LIVE, "address.txt"), "utf8").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(savedAddress)) throw new Error("resume: saved address is not an address");
}
const redact = (s) => String(s).split(PASS).join("<pass>").split(BACKUP_PASS).join("<backup-pass>");
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail: redact(detail) }); console.log((ok ? "PASS " : "FAIL ") + name + (detail ? " — " + redact(detail) : "")); };
let n = RESUME && existsSync(SHOTS) ? Math.max(0, ...readdirSync(SHOTS).map((f) => Number(/^(\d+)-/.exec(f)?.[1] ?? 0))) : 0;
const shot = async (page, name) => { n += 1; await page.waitForTimeout(600); await page.screenshot({ path: join(SHOTS, String(n).padStart(2, "0") + "-" + name + ".png") }); };
const tid = (p, id) => p.getByTestId(id);
const send = (page, msg) => page.evaluate((m) => chrome.runtime.sendMessage(m), msg);
async function rpc(method, params) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()).result;
}

const ctx = await chromium.launchPersistentContext(join(LIVE, "profile"), {
  channel: "msedge", headless: true, acceptDownloads: true,
  args: ["--disable-extensions-except=" + EXT, "--load-extension=" + EXT, "--no-first-run", "--no-default-browser-check"],
});
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 20000 });
const id = new URL(sw.url()).host;
const url = (p) => "chrome-extension://" + id + "/" + p;
const summary = { address: null, txHash: null, userOpHash: null };
async function chainView(address) {
  const code = await rpc("eth_getCode", [address, "latest"]);
  const used = await rpc("eth_call", [{ to: address, data: "0x3520e427" }, "latest"]);
  const deployed = typeof code === "string" && code.length > 4;
  return { deployed, leavesUsed: deployed && typeof used === "string" && used !== "0x" ? Number(BigInt(used)) : 0 };
}
let pop = null;
async function resumeFromHome() {
  pop = await ctx.newPage(); await pop.setViewportSize({ width: 360, height: 600 }); await pop.goto(url("popup.html"));
  const locked = await Promise.race([
    tid(pop, "unlock-pass").waitFor({ timeout: 60000 }).then(() => true).catch(() => new Promise(() => {})),
    tid(pop, "balance").waitFor({ timeout: 60000 }).then(() => false).catch(() => new Promise(() => {})),
  ]).catch(() => { throw new Error("resume: neither the unlock screen nor Home appeared"); });
  if (locked) { await tid(pop, "unlock-pass").fill(PASS); await tid(pop, "unlock").click(); }
  await tid(pop, "balance").getByText("QMS").waitFor({ timeout: 90000 });
  await pop.waitForTimeout(1500);
  const v0 = (await send(pop, { type: "getAccountView" })).data;
  summary.address = v0.address;
  const sameAccount = v0.address?.toLowerCase() === savedAddress.toLowerCase();
  check("resume: saved wallet unlocked, same account as the first run", sameAccount, v0.address);
  check("resume: account still undeployed with no key used", v0.status?.deployed === false && v0.leaf.used === 0, "deployed=" + v0.status?.deployed + " used=" + v0.leaf.used);
  const bal = BigInt(await rpc("eth_getBalance", [v0.address, "latest"]) ?? "0x0");
  check("resume: account already funded", bal > 0n, String(bal) + " wei");
  if (bal === 0n) throw new Error("resume: account is not funded");
  const alerts = (await send(pop, { type: "getSecurityAlerts" })).data;
  check("resume: no security alerts before the first send", (alerts?.alerts ?? []).length === 0 && (await tid(pop, "security-alerts").count()) === 0, JSON.stringify(alerts?.alerts));
  const state = { deployed: v0.status?.deployed, leafUsed: v0.leaf?.used ?? 0 };
  const chain = await chainView(v0.address);
  // C-03: a profile restored from an older copy must not sign a leaf that an earlier run may already have signed.
  const rb = rollbackCheck({ address: v0.address, state, chain, marker: readMarker(), anchor: readAnchor() });
  check("resume: profile matches the chain and the run marker (no rollback)", rb.ok, rb.reasons.join("; "));
  if (!rb.ok) throw new Error("resume refused: " + rb.reasons.join("; "));
  // C-02: failed checks abort; a deployed account or used leaf aborts unless --force.
  const decision = resumeDecision({
    checks: [
      { name: "same account as the first run", ok: sameAccount, fatal: true },
      { name: "account still undeployed with no key used", ok: v0.status?.deployed === false && v0.leaf.used === 0 },
      { name: "no security alerts before the first send", ok: (alerts?.alerts ?? []).length === 0 },
    ],
    state, chain, force: FORCE,
  });
  if (!decision.proceed) throw new Error("resume refused: " + decision.reasons.join("; "));
  if (FORCE) console.log("resume: --force given; continuing even if the account is deployed or a leaf was used");
  await shot(pop, "popup-home-resumed");
}
try {
  if (RESUME) {
    await resumeFromHome();
  } else {
  const ob = await ctx.newPage(); await ob.setViewportSize({ width: 1280, height: 900 }); await ob.goto(url("onboarding.html"));
  await tid(ob, "welcome").waitFor();
  await shot(ob, "onboarding-welcome");
  await tid(ob, "start-create").click();
  await tid(ob, "create-pass").fill(PASS);
  await tid(ob, "create-confirm").fill(PASS);
  await shot(ob, "onboarding-create");
  await tid(ob, "create-submit").click();
  await tid(ob, "backup").waitFor({ timeout: 90000 });
  await tid(ob, "phrase-create").click();
  await tid(ob, "phrase-grid").waitFor({ timeout: 30000 });
  const words = (await tid(ob, "phrase-word").allInnerTexts()).map((w) => w.trim());
  BACKUP_PASS = words.join(" "); // the 12-word recovery phrase encrypts the backup file
  await tid(ob, "phrase-wrote").check();
  await tid(ob, "phrase-continue").click();
  await tid(ob, "phrase-quiz").waitFor();
  for (let i = 1; i <= 12; i++) if (await tid(ob, "quiz-" + i).count()) await tid(ob, "quiz-" + i).fill(words[i - 1]);
  await tid(ob, "quiz-submit").click();
  await tid(ob, "backup-download").waitFor({ timeout: 10000 });
  const [dl] = await Promise.all([ob.waitForEvent("download", { timeout: 60000 }), tid(ob, "backup-download").click()]);
  await dl.saveAs(join(LIVE, "backup.json"));
  writeFileSync(join(LIVE, "secrets.json"), JSON.stringify({ note: "Testnet live-run wallet. Keep private.", passphrase: PASS, backupPassphrase: BACKUP_PASS }), { mode: 0o600 });
  restrictToCurrentUser(join(LIVE, "secrets.json"));
  try { restrictToCurrentUser(join(LIVE, "backup.json")); } catch { /* backup stays as downloaded */ }
  await shot(ob, "onboarding-backup");
  await tid(ob, "ack-offline").check();
  await tid(ob, "ack-remember").check();
  await tid(ob, "backup-finish").click();
  await tid(ob, "done").waitFor();
  await shot(ob, "onboarding-done");

  pop = await ctx.newPage(); await pop.setViewportSize({ width: 360, height: 600 }); await pop.goto(url("popup.html"));
  await tid(pop, "balance").getByText("QMS").waitFor({ timeout: 30000 });
  const v0 = (await send(pop, { type: "getAccountView" })).data;
  summary.address = v0.address;
  check("fresh account on the v2_2 factory", /^0x[0-9a-fA-F]{40}$/.test(v0.address) && v0.leaf.used === 0 && v0.status?.deployed === false, v0.address);
  await shot(pop, "popup-home-unfunded");
  await tid(pop, "go-receive").click();
  await tid(pop, "qr").waitFor();
  await shot(pop, "popup-receive");
  await tid(pop, "tab-home").click();
  writeFileSync(join(LIVE, "address.txt"), v0.address);
  updateMarker({ address: v0.address, leafUsed: 0 });
  console.log("ADDRESS " + v0.address);

  // Funding happens outside: wait for a balance.
  let bal = 0n;
  for (let i = 0; i < 120 && bal === 0n; i++) { bal = BigInt(await rpc("eth_getBalance", [v0.address, "latest"]) ?? "0x0"); if (bal === 0n) await pop.waitForTimeout(5000); }
  check("account funded", bal > 0n, String(bal) + " wei");
  if (bal === 0n) throw new Error("not funded");
  await pop.reload();
  await tid(pop, "balance").getByText("QMS").waitFor({ timeout: 30000 });
  await pop.waitForTimeout(1500);
  await shot(pop, "popup-home-funded");

  }
  if (DRY) {
    console.log("DRY resume: stopped on the home screen, nothing signed");
  } else {
  await tid(pop, "go-send").click();
  await tid(pop, "send-to").fill(RECIPIENT);
  await tid(pop, "send-amount").fill(AMOUNT);
  await shot(pop, "popup-send");
  await tid(pop, "review").click();
  await tid(pop, "review-amount").waitFor({ timeout: 90000 });
  if (await tid(pop, "ack-new").count()) await tid(pop, "ack-new").click();
  check("review shows the deploy note", await pop.getByText(/deploy/i).first().isVisible());
  await shot(pop, "popup-review-first-send");
  // Record the send before it is signed, so a later resume can detect a profile rolled back to before it.
  updateMarker({ address: summary.address, sendStarted: true });
  await tid(pop, "confirm-send").click();
  await tid(pop, "sent-title").waitFor({ timeout: 180000 });
  for (let i = 0; i < 36; i++) { if ((await tid(pop, "sent-title").innerText()).includes("Confirmed")) break; await pop.waitForTimeout(5000); }
  const title = await tid(pop, "sent-title").innerText();
  await shot(pop, "popup-sent");
  const act = (await send(pop, { type: "getActivity" })).data;
  const item = (act?.items ?? act ?? []).find?.((x) => x.kind === "send");
  summary.txHash = item?.txHash ?? null; summary.userOpHash = item?.userOpHash ?? null;
  check("first send confirmed on chain", title.includes("Confirmed") && !!summary.txHash, title + " tx=" + summary.txHash);
  const code = await rpc("eth_getCode", [summary.address, "latest"]);
  check("account deployed by the first send", typeof code === "string" && code.length > 4);

  await tid(pop, "tab-home").click();
  await pop.waitForTimeout(2000);
  const v1 = (await send(pop, { type: "getAccountView" })).data;
  check("home shows a deployed account with one key used", v1.status?.deployed === true && v1.leaf.used >= 1, "used=" + v1.leaf.used);
  updateMarker({ address: summary.address, leafUsed: v1.leaf?.used ?? 0 });
  await shot(pop, "popup-home-deployed");

  const c1 = (await send(pop, { type: "checkSecurity" })).data;
  await pop.waitForTimeout(3000);
  const c2 = (await send(pop, { type: "checkSecurity" })).data;
  const notes = await sw.evaluate(() => chrome.notifications.getAll());
  check("security watch quiet after our own send", (c1.alerts ?? []).length === 0 && (c2.alerts ?? []).length === 0 && Object.keys(notes).length === 0 && (await tid(pop, "security-alerts").count()) === 0, JSON.stringify({ c1: c1.alerts, c2: c2.alerts, notes: Object.keys(notes) }));
  const alarm = await sw.evaluate(() => chrome.alarms.get("qms-security-watch"));
  check("security watch alarm scheduled", !!alarm && alarm.periodInMinutes === 5, JSON.stringify(alarm));

  await tid(pop, "tab-activity").click();
  await tid(pop, "activity-list").waitFor();
  await shot(pop, "popup-activity");
  await tid(pop, "tab-home").click();
  await pop.getByRole("button", { name: "Key rotation" }).click();
  await tid(pop, "rotation-plan").waitFor();
  await pop.waitForTimeout(1500);
  check("rotation screen: deployed, nothing pending", (await tid(pop, "rotation-phase").innerText()).includes("No rotation pending") && !(await tid(pop, "rotate").isDisabled()));
  await shot(pop, "popup-rotation");
  await tid(pop, "tab-settings").click();
  await tid(pop, "autolock").waitFor();
  await shot(pop, "popup-settings");
  await tid(pop, "lock-now").click();
  await tid(pop, "unlock-pass").waitFor();
  const lk = (await send(pop, { type: "checkSecurity" })).data;
  await pop.waitForTimeout(1500);
  check("locked check stays quiet", (lk.alerts ?? []).length === 0 && (await tid(pop, "security-alerts").count()) === 0, JSON.stringify(lk.alerts));
  await shot(pop, "popup-unlock");
  await tid(pop, "unlock-pass").fill(PASS);
  await tid(pop, "unlock").click();
  await tid(pop, "balance").getByText("QMS").waitFor({ timeout: 60000 });
  }
} catch (e) {
  check("live run completed", false, String(e?.message ?? e).split("\n")[0]);
}
await ctx.close();
writeFileSync(join(LIVE, RESUME ? (DRY ? "summary-resume-dry.json" : "summary-resume.json") : "summary.json"), JSON.stringify({ ...summary, results }, null, 2));
const failed = results.filter((r) => !r.ok).length;
console.log("SUMMARY " + JSON.stringify(summary));
console.log("\n" + (results.length - failed) + "/" + results.length + " checks passed");
process.exit(failed ? 1 : 0);
