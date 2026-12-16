// Live run of the built extension against QMS Testnet 2 (v2_2 factory) and the local bundler, in Edge.
// Creates a fresh wallet, waits for funding (done outside this script), deploys it with one small first send,
// checks the security watch stays quiet and saves real screenshots. Passphrases are random and never printed;
// they are saved only to the local live folder (outside the repo) so the testnet wallet stays recoverable.
// Usage: node e2e/live.mjs <live-folder> <recipient> <amount>
import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const here = fileURLToPath(new URL(".", import.meta.url));
const EXT = resolve(here, "../dist");
const SHOTS = resolve(here, "../../../docs/extension/real");
const [LIVE, RECIPIENT, AMOUNT] = process.argv.slice(2);
if (!LIVE || !/^0x[0-9a-fA-F]{40}$/.test(RECIPIENT ?? "") || !AMOUNT) throw new Error("usage: node e2e/live.mjs <live-folder> <recipient> <amount>");
mkdirSync(SHOTS, { recursive: true });
mkdirSync(LIVE, { recursive: true });
const RPC = "https://rpc.testnet.qms.finance";
const WORDS = ["amber", "basalt", "cedar", "delta", "ember", "fjord", "garnet", "harbor", "indigo", "juniper", "kelp", "lumen", "maple", "nectar", "onyx", "prism", "quartz", "raven", "sierra", "tundra"];
const randomPass = () => { const b = randomBytes(8); return [...b.subarray(0, 5)].map((x) => WORDS[x % WORDS.length]).join("-") + "-" + b.readUInt16BE(5) + "-" + randomBytes(6).toString("base64url"); };
const PASS = randomPass(), BACKUP_PASS = randomPass();
const redact = (s) => String(s).split(PASS).join("<pass>").split(BACKUP_PASS).join("<backup-pass>");
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail: redact(detail) }); console.log((ok ? "PASS " : "FAIL ") + name + (detail ? " — " + redact(detail) : "")); };
let n = 0;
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
try {
  const ob = await ctx.newPage(); await ob.setViewportSize({ width: 1280, height: 900 }); await ob.goto(url("onboarding.html"));
  await tid(ob, "welcome").waitFor();
  await shot(ob, "onboarding-welcome");
  await tid(ob, "start-create").click();
  await tid(ob, "create-pass").fill(PASS);
  await tid(ob, "create-confirm").fill(PASS);
  await shot(ob, "onboarding-create");
  await tid(ob, "create-submit").click();
  await tid(ob, "backup").waitFor({ timeout: 90000 });
  await tid(ob, "backup-pass").fill(BACKUP_PASS);
  await tid(ob, "backup-confirm").fill(BACKUP_PASS);
  const [dl] = await Promise.all([ob.waitForEvent("download", { timeout: 60000 }), tid(ob, "backup-download").click()]);
  await dl.saveAs(join(LIVE, "backup.json"));
  writeFileSync(join(LIVE, "secrets.json"), JSON.stringify({ note: "Testnet live-run wallet. Keep private.", passphrase: PASS, backupPassphrase: BACKUP_PASS }));
  await shot(ob, "onboarding-backup");
  await tid(ob, "ack-offline").check();
  await tid(ob, "ack-remember").check();
  await tid(ob, "backup-finish").click();
  await tid(ob, "done").waitFor();
  await shot(ob, "onboarding-done");

  const pop = await ctx.newPage(); await pop.setViewportSize({ width: 360, height: 600 }); await pop.goto(url("popup.html"));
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

  await tid(pop, "go-send").click();
  await tid(pop, "send-to").fill(RECIPIENT);
  await tid(pop, "send-amount").fill(AMOUNT);
  await shot(pop, "popup-send");
  await tid(pop, "review").click();
  await tid(pop, "review-amount").waitFor({ timeout: 90000 });
  if (await tid(pop, "ack-new").count()) await tid(pop, "ack-new").click();
  check("review shows the deploy note", await pop.getByText(/deploy/i).first().isVisible());
  await shot(pop, "popup-review-first-send");
  await tid(pop, "confirm-send").click();
  await tid(pop, "sent-title").waitFor({ timeout: 180000 });
  for (let i = 0; i < 36; i++) { if ((await tid(pop, "sent-title").innerText()).includes("Confirmed")) break; await pop.waitForTimeout(5000); }
  const title = await tid(pop, "sent-title").innerText();
  await shot(pop, "popup-sent");
  const act = (await send(pop, { type: "getActivity" })).data;
  const item = (act?.items ?? act ?? []).find?.((x) => x.kind === "send");
  summary.txHash = item?.txHash ?? null; summary.userOpHash = item?.userOpHash ?? null;
  check("first send confirmed on chain", title.includes("Confirmed") && !!summary.txHash, title + " tx=" + summary.txHash);
  const code = await rpc("eth_getCode", [v0.address, "latest"]);
  check("account deployed by the first send", typeof code === "string" && code.length > 4);

  await tid(pop, "tab-home").click();
  await pop.waitForTimeout(2000);
  const v1 = (await send(pop, { type: "getAccountView" })).data;
  check("home shows a deployed account with one key used", v1.status?.deployed === true && v1.leaf.used >= 1, "used=" + v1.leaf.used);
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
} catch (e) {
  check("live run completed", false, String(e?.message ?? e).split("\n")[0]);
}
await ctx.close();
writeFileSync(join(LIVE, "summary.json"), JSON.stringify({ ...summary, results }, null, 2));
const failed = results.filter((r) => !r.ok).length;
console.log("SUMMARY " + JSON.stringify(summary));
console.log("\n" + (results.length - failed) + "/" + results.length + " checks passed");
process.exit(failed ? 1 : 0);
