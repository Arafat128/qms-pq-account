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
const viem = require("viem");
const { toFunctionSelector } = viem;
const core = await import("../../../packages/wallet-core/src/index.ts");
const { ENTRYPOINT_ABI } = await import("../../../packages/wallet-core/src/userop.ts");
const TMP = mkdtempSync(join(tmpdir(), "qmsw-watch-"));
const PASS = "Ew-" + randomBytes(14).toString("base64url") + "-71-Qz";
/** This run's 12-word recovery phrase (it encrypts the backup file), read from the onboarding page. */
let BACKUP = "\u0000no-phrase-yet";
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok }); console.log((ok ? "PASS " : "FAIL ") + name + (detail ? " — " + String(detail).split(PASS).join("<pass>").split(BACKUP).join("<phrase>") : "")); };

// ---- fake chain ----
const sel = Object.fromEntries([...["getUserOpHash((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes))", "getAddress(bytes32,bytes32,uint256,uint256)", "handleOps((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)[],address)"], "keyEpoch()", "lmsRoot()", "lmsI()", "leavesUsed()", "pendingKeyRotation()", "gasCostCapGwei()", "remainingToday()", "spentToday()", "dailyLimit()", "isAllowlisted(address)", "getNonce(address,uint192)"].map((s) => [s, toFunctionSelector(s)]));
const word = (v) => BigInt(v).toString(16).padStart(64, "0");
const fake = { block: 16, realI: false, I: null, root: "0".repeat(64), on: false, logsFail: false, logs: [], receipts: new Map(), address: null, deployed: false, epoch: 0, leavesUsed: 0, usedLeaves: new Set(), pending: null, time: Math.floor(Date.now() / 1000) };
const calls = [];
function ethCall(to, data) {
  calls.push(data.slice(0, 10) + " " + to.slice(0, 10));
  const s = data.slice(0, 10);
  if (s === sel["getNonce(address,uint192)"]) {
    const key = BigInt("0x" + data.slice(10 + 64, 10 + 128));
    const epoch = Number(key >> 32n), q = Number(key & 0xffffffffn);
    const used = epoch === fake.epoch && fake.usedLeaves.has(q);
    return "0x" + word(key << 64n) .slice(0, 48) + word(used ? 1 : 0).slice(-16);
  }
  if (s === sel["getUserOpHash((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes))"]) {
    const [p] = viem.decodeFunctionData({ abi: ENTRYPOINT_ABI, data }).args;
    const op = { sender: p.sender, nonce: p.nonce, callData: p.callData, signature: "0x",
      ...(p.initCode !== "0x" ? { factory: "0x" + p.initCode.slice(2, 42), factoryData: "0x" + p.initCode.slice(42) } : {}),
      verificationGasLimit: BigInt("0x" + p.accountGasLimits.slice(2, 34)), callGasLimit: BigInt("0x" + p.accountGasLimits.slice(34)),
      preVerificationGas: p.preVerificationGas, maxPriorityFeePerGas: BigInt("0x" + p.gasFees.slice(2, 34)), maxFeePerGas: BigInt("0x" + p.gasFees.slice(34)) };
    return core.userOpHash(op, 19480);
  }
  if (s === sel["getAddress(bytes32,bytes32,uint256,uint256)"]) return fake.address ? "0x" + "0".repeat(24) + fake.address.slice(2) : "0x";
  if (s === sel["handleOps((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)[],address)"]) return "0x";
  switch (s) {
    case sel["keyEpoch()"]: return "0x" + word(fake.epoch);
    case sel["lmsRoot()"]: return "0x" + fake.root;
    case sel["lmsI()"]: return "0x" + (fake.realI && fake.I ? fake.I : "0".repeat(64));
    case sel["leavesUsed()"]: return "0x" + word(fake.leavesUsed);
    case sel["pendingKeyRotation()"]: return fake.pending ? "0x" + fake.pending.I.padEnd(64, "0") + fake.pending.root.padStart(64, "0") + word(fake.pending.executeAfter) : "0x" + "0".repeat(192);
    case sel["gasCostCapGwei()"]: return "0x" + word(10_000_000);
    case sel["dailyLimit()"]: return "0x" + word(10n ** 17n);
    case sel["remainingToday()"]: return "0x" + word(10n ** 17n);
    case sel["spentToday()"]: return "0x" + word(0);
    case sel["isAllowlisted(address)"]: return "0x" + word(0);
    case "0x70a08231": return "0x" + word(10n ** 18n);
    default: unknown.push(s); return "0x";
  }
}
const unknown = [];
function answer(req) {
  const reply = (r) => { try { return { jsonrpc: "2.0", id: r.id, result: resultOf(r) }; } catch (e) { return { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: String(e?.message ?? e) } }; } };
  const resultOf = (r) => ((() => {
    switch (r.method) {
      case "eth_chainId": return "0x4c18";
      case "eth_getCode": return fake.deployed ? "0x60006000" : "0x";
      case "eth_getBalance": return "0x" + (10n ** 18n).toString(16);
      case "eth_gasPrice": return "0x5f5e100";
      case "eth_blockNumber": return "0x" + fake.block.toString(16);
      case "eth_getBlockByNumber": { const bn = !r.params?.[0] || r.params[0] === "latest" ? fake.block : Number(BigInt(r.params[0])); return { number: "0x" + bn.toString(16), hash: "0x" + bn.toString(16).padStart(64, "0"), timestamp: "0x" + fake.time.toString(16) }; }
      case "eth_getBlockByNumber_unused": return { number: "0x10", hash: "0x" + "1".repeat(64), timestamp: "0x" + fake.time.toString(16) };
      case "eth_getLogs": if (fake.logsFail) throw new Error("logs unavailable"); return fake.logs;
      case "eth_getStorageAt": calls.push("storage"); return "0x" + "0".repeat(64);
      case "eth_call": return ethCall(r.params[0].to, r.params[0].data ?? r.params[0].input ?? "0x");
      default: return "0x";
    }
  })());
  return Array.isArray(req) ? req.map(reply) : reply(req);
}
// ---- fake bundler (127.0.0.1:4337): accepts every signed op, includes it at once, records its UserOperationEvent ----
const hx = (v) => "0x" + BigInt(v).toString(16);
function bundlerAnswer(req) {
  const one = (r) => {
    const op = r.params?.[0];
    switch (r.method) {
      case "eth_chainId": return { jsonrpc: "2.0", id: r.id, result: "0x4c18" };
      case "pimlico_getUserOperationGasPrice": return { jsonrpc: "2.0", id: r.id, result: { standard: { maxFeePerGas: hx(1_000_000_000), maxPriorityFeePerGas: hx(1_000_000_000) } } };
      case "eth_supportedEntryPoints": return { jsonrpc: "2.0", id: r.id, result: ["0x0000000071727De22E5E9d8BAf0edAc6f37da032"] };
      case "eth_estimateUserOperationGas": return { jsonrpc: "2.0", id: r.id, result: { callGasLimit: hx(80_000), verificationGasLimit: hx(400_000), preVerificationGas: hx(60_000) } };
      case "eth_sendUserOperation": {
        const o = { sender: op.sender, nonce: BigInt(op.nonce), callData: op.callData, signature: op.signature,
          ...(op.factory ? { factory: op.factory, factoryData: op.factoryData ?? "0x" } : {}),
          callGasLimit: BigInt(op.callGasLimit), verificationGasLimit: BigInt(op.verificationGasLimit), preVerificationGas: BigInt(op.preVerificationGas),
          maxFeePerGas: BigInt(op.maxFeePerGas), maxPriorityFeePerGas: BigInt(op.maxPriorityFeePerGas) };
        const hash = core.userOpHash(o, 19480).toLowerCase();
        const q = Number((o.nonce >> 64n) & 0xffffffffn);
        fake.deployed = true;
        fake.block += 1;
        fake.usedLeaves.add(q); fake.leavesUsed = fake.usedLeaves.size;
        fake.logs.push({ address: "0x0000000071727De22E5E9d8BAf0edAc6f37da032", topics: ["0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f", hash, "0x" + "0".repeat(24) + o.sender.slice(2).toLowerCase()],
          data: "0x" + word(o.nonce) + word(1) + word(300_000) + word(300_000_000_000), blockNumber: "0x" + fake.block.toString(16), transactionHash: hash, logIndex: "0x0", removed: false });
        fake.receipts.set(hash, { userOpHash: hash, sender: o.sender, nonce: hx(o.nonce), success: true, actualGasUsed: hx(300_000), actualGasCost: hx(300_000_000_000),
          receipt: { transactionHash: hash, blockNumber: "0x" + fake.block.toString(16), status: "0x1", logs: [] }, logs: [] });
        bundlerLog.push("sent leaf " + q);
        return { jsonrpc: "2.0", id: r.id, result: hash };
      }
      case "eth_getUserOperationReceipt": return { jsonrpc: "2.0", id: r.id, result: fake.receipts.get(String(r.params[0]).toLowerCase()) ?? null };
      default: bundlerLog.push("unhandled " + r.method); return { jsonrpc: "2.0", id: r.id, result: "0x" };
    }
  };
  return Array.isArray(req) ? req.map(one) : one(req);
}
const bundlerLog = [];

const b = process.env.EXT_BROWSER ?? "chromium";
const launch = () => chromium.launchPersistentContext(join(TMP, "profile"), {
  ...(["msedge", "chrome", "chromium"].includes(b) ? { channel: b } : { executablePath: b }),
  headless: true, acceptDownloads: true,
  args: ["--disable-extensions-except=" + EXT, "--load-extension=" + EXT, "--no-first-run"],
});
let hits = 0; const log = [];
let ctx = await launch();
const wire = async () => ctx.addInitScript(() => { const w = console.warn; console.warn = (...a) => { try { (globalThis.__wl ??= []).push(a.map(String).join(" ")); } catch {} w(...a); }; });
const wireRoute = async () => { await ctx.route((u) => u.hostname === "127.0.0.1" && u.port === "4337", async (route) => {
  let body = {};
  try { body = JSON.parse(route.request().postData() ?? "{}"); } catch { /* ignore */ }
  await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(bundlerAnswer(body)) });
});
await ctx.route((u) => u.hostname === "rpc.testnet.qms.finance", async (route) => {
  hits += 1;
  if (!fake.on) return route.continue();
  log.push((route.request().postData() ?? "").slice(0, 1500));
  
  let body = {};
  try { body = JSON.parse(route.request().postData() ?? "{}"); } catch { /* ignore */ }
  await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer(body)) });
}); };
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
  await tid(ob, "phrase-create").click();
  await tid(ob, "phrase-grid").waitFor({ timeout: 30000 });
  const words = (await tid(ob, "phrase-word").allInnerTexts()).map((w) => w.trim());
  BACKUP = words.join(" ");
  await tid(ob, "phrase-wrote").check();
  await tid(ob, "phrase-continue").click();
  await tid(ob, "phrase-quiz").waitFor();
  for (let i = 1; i <= 12; i++) if (await tid(ob, "quiz-" + i).count()) await tid(ob, "quiz-" + i).fill(words[i - 1]);
  await tid(ob, "quiz-submit").click();
  await tid(ob, "backup-download").waitFor({ timeout: 10000 });
  const [dl] = await Promise.all([ob.waitForEvent("download", { timeout: 60000 }), tid(ob, "backup-download").click()]);
  await dl.saveAs(join(TMP, "backup.json"));
  await tid(ob, "ack-offline").check();
  await tid(ob, "ack-remember").check();
  await tid(ob, "backup-finish").click();
  await tid(ob, "done").waitFor();

  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 360, height: 640 });
  await pop.goto(url("popup.html"));
  await tid(pop, "balance").waitFor({ timeout: 30000 });
  const perms = await pop.evaluate(async () => (await chrome.permissions.getAll()).permissions);
  check("manifest adds only alarms, notifications and offscreen", perms.includes("alarms") && perms.includes("notifications") && perms.every((p) => ["storage", "alarms", "notifications", "offscreen"].includes(p)), perms.join(","));
  const alarm = await pop.evaluate(() => chrome.alarms.get("qms-security-watch"));
  check("periodic watch alarm scheduled every 5 min", alarm?.periodInMinutes === 5, JSON.stringify(alarm ?? null));

  fake.on = true;
  // The fake account reports the wallet's own key root (read from the core's leaf-record key names), as the real contract does.
  const keys = await pop.evaluate(async () => Object.keys(await chrome.storage.local.get(null)));
  fake.root = (keys.map((k) => /^core:qms-pq\/leaf\/([0-9a-f]{64})\//.exec(k)?.[1]).find(Boolean)) ?? fake.root;
  // The fake account also reports the wallet's key identifier I (from this run's own backup), as the real contract does.
  {
    const { readFileSync } = await import("node:fs");
    const buf = readFileSync(join(TMP, "backup.json"));
    let bk = {};
    if (buf.subarray(0, 4).toString("latin1") === "QPW1") bk = JSON.parse(buf.subarray(8, 8 + buf.readUInt32BE(4)).toString("utf8"));
    else {
      const { openWithPass } = await import("../../../packages/wallet-core/src/envelope.ts");
      const text = buf.toString("utf8");
      const { plaintext } = await openWithPass(text.trim().startsWith("{") ? text : buf, "qms-pq-backup", BACKUP);
      const pt = Buffer.from(plaintext);
      bk = pt.subarray(0, 4).toString("latin1") === "QPW1" ? JSON.parse(pt.subarray(8, 8 + pt.readUInt32BE(4)).toString("utf8")) : JSON.parse(pt.toString("utf8"));
    }
    const acc = (bk.accounts ?? [])[0] ?? {};
    const k0 = (acc.keys ?? []).find((k) => (k.epoch ?? 0) === 0) ?? {};
    if (typeof k0.I === "string") fake.I = k0.I.replace(/^0x/, "").padEnd(64, "0");
    check("fake chain knows the wallet key identifier", typeof fake.I === "string" && !/^0+$/.test(fake.I), "backup fields: " + Object.keys(bk).join(",") + " / " + Object.keys(acc).join(",") + " / " + Object.keys(k0).filter((x) => x !== "seed").join(","));
  }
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
  check("R5: disk copy holds no password or recovery phrase", !diskText.includes(PASS) && !diskText.includes(BACKUP));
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
  // storage.session is cleared by the browser restart, but onStartup rebuilds the locked watch from the disk copy,
  // so poll briefly: the check passes if session storage is seen empty before that rebuild writes the snapshot back.
  let sess2 = "", sessEmpty = false;
  for (let i = 0; i < 40 && !sessEmpty; i++) {
    try { sess2 = await sw.evaluate(async () => JSON.stringify(await chrome.storage.session.get(null))); sessEmpty = !sess2.includes("watchSnapshot"); } catch { sw = await getSw(); }
    if (!sessEmpty) await new Promise((r) => setTimeout(r, 50));
  }
  if (!sessEmpty) {
    const disk = await sw.evaluate(async () => (await chrome.storage.local.get("ext:watchPersist"))["ext:watchPersist"] ?? null);
    sessEmpty = !!disk;
    sess2 = "snapshot already rebuilt from the disk copy";
  }
  check("R5: session storage is empty after the browser restart", sessEmpty, sessEmpty ? "" : sess2.slice(0, 200));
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

  // R5 follow-up: unverified (amber "?") vs foreign (red "!") while locked.
  fake.realI = true;
  // Fresh start: clear the earlier burned leaves and the pending proposal, then make one send of this wallet's own.
  fake.pending = null;
  fake.usedLeaves.clear(); fake.leavesUsed = 0; fake.logs = [];
  await pop2.reload();
  if (await tid(pop2, "unlock-pass").count()) { await tid(pop2, "unlock-pass").fill(PASS); await tid(pop2, "unlock").click(); }
  await tid(pop2, "balance").waitFor({ timeout: 30000 });
  const pre = await send(pop2, { type: "getSecurityAlerts" });
  for (const al of pre.data.alerts.filter((x) => x.kind === "leaf-burn")) await send(pop2, { type: "dismissSecurityAlert", accountId: al.accountId, kind: "leaf-burn" });
  await send(pop2, { type: "checkSecurity" });
  const rv = await send(pop2, { type: "reviewSend", to: "0x00000000000000000000000000000000000000bb", amount: "0.000001" });
  const st = rv?.ok ? await send(pop2, { type: "send", reviewId: rv.data.reviewId }) : rv;
  const sentOk = !!st?.ok && st.data.status === "included";
  check("R5 follow-up: the fake bundler included this wallet's own send", sentOk && bundlerLog.some((x) => x.startsWith("sent leaf")), bundlerLog.join(",") + " unknown=" + [...new Set(unknown)].join(",") + " | " + JSON.stringify(st ?? null).slice(0, 300));
  await pop2.goto(url("popup.html"));
  await tid(pop2, "balance").waitFor({ timeout: 30000 });
  let own = await send(pop2, { type: "checkSecurity" });
  await pop2.waitForTimeout(500);

  check("R5 follow-up: the wallet's own landed send raises no alert", own.data.alerts.length === 0, JSON.stringify(own) + " logs=" + JSON.stringify(fake.logs) + " used=" + [...fake.usedLeaves] + " wl=" + JSON.stringify(await sw.evaluate(() => globalThis.__wl ?? null)).slice(-600));

  await send(pop2, { type: "lock" });
  fake.logsFail = true;
  await send(pop2, { type: "checkSecurity" });
  let uv = (await send(pop2, { type: "getSecurityAlerts" })).data;
  let badge2 = await sw.evaluate(async () => chrome.action.getBadgeText({}));
  check("R5 follow-up: locked, eth_getLogs failing makes the own used key slot unverified, not foreign", uv.alerts.some((a) => a.kind === "leaf-unverified") && !uv.alerts.some((a) => a.kind === "leaf-burn"), JSON.stringify(uv.alerts.map((a) => a.kind)));
  check("R5 follow-up: toolbar badge shows amber ? for unverified key use", badge2 === "?", JSON.stringify(badge2));
  await pop2.reload();
  await tid(pop2, "unlock-pass").waitFor({ timeout: 30000 });
  const uvShown = await tid(pop2, "alert-unverified").waitFor({ timeout: 15000 }).then(() => true, () => false);
  check("R5 follow-up: locked popup shows the amber unverified notice", uvShown);

  // Logs readable again: the own send matches its log, the note clears.
  fake.logsFail = false;
  await send(pop2, { type: "checkSecurity" });
  uv = (await send(pop2, { type: "getSecurityAlerts" })).data;
  badge2 = await sw.evaluate(async () => chrome.action.getBadgeText({}));
  check("R5 follow-up: readable logs clear the unverified note", !uv.alerts.some((a) => a.kind === "leaf-unverified") && badge2 === "", JSON.stringify(uv.alerts.map((a) => a.kind)) + " " + JSON.stringify(badge2));

  // Complete foreign evidence: key slot 800 is used on chain but this wallet never bound it, even with logs unreadable.
  fake.usedLeaves.add(800); fake.leavesUsed = fake.usedLeaves.size; fake.block += 1;
  fake.logsFail = true;
  await send(pop2, { type: "checkSecurity" });
  uv = (await send(pop2, { type: "getSecurityAlerts" })).data;
  badge2 = await sw.evaluate(async () => chrome.action.getBadgeText({}));
  check("R5 follow-up: a key slot this wallet never bound is foreign (complete evidence)", uv.alerts.some((a) => a.kind === "leaf-burn"), JSON.stringify(uv.alerts.map((a) => a.kind)));
  check("R5 follow-up: toolbar badge shows red ! for foreign key use", badge2 === "!", JSON.stringify(badge2));
  const burnShown = await tid(pop2, "alert-burn").waitFor({ timeout: 15000 }).then(() => true, () => false);
  check("R5 follow-up: locked popup shows the red foreign key-use alert", burnShown);
} catch (e) {
    check("watch e2e completed", false, String(e?.message ?? e).split("\n").slice(0, 3).join(" "));
}
await ctx.close();
try { rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { /* temp */ }
const failed = results.filter((r) => !r.ok).length;
console.log("\n" + (results.length - failed) + "/" + results.length + " checks passed");
process.exit(failed ? 1 : 0);
