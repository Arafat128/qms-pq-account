// R5 extension hardening: the locked watch survives a browser restart, pending-send and funds wording, lookalike
// recipients, sender checks, and R4-10/11/12 across a restart. Real background worker + real WalletCore over FakeNet.
import { describe, expect, it } from "vitest";
import { boot, FOREIGN, PASS, RECIPIENT } from "./harness";
import { nonceKey } from "../../../packages/wallet-core/src/userop.ts";
type Hex = `0x${string}`;

const T = 90_000;
type H = Awaited<ReturnType<typeof boot>>;
const kinds = (v: any) => v.alerts.map((a: any) => a.kind).sort();
const notes = (h: H, id: string, kind: string) => h.notifications.filter((n) => n.id === "qms-watch:" + id + ":" + kind).length;
const lock = (h: H) => h.ok({ type: "lock" });
const unlock = (h: H) => h.ok({ type: "unlock", passphrase: PASS });
const lockedView = async (h: H) => { await h.fireAlarm(); return h.ok<any>({ type: "getSecurityAlerts" }); };
const persisted = (h: H) => h.local.m.get("ext:watchPersist") as any;

/** Browser restart: same chain and disk, session storage and worker memory gone. */
async function restart(h: H) {
  // Let the old worker's queued watch run finish before the "browser" goes away (checkSecurity waits for it).
  await h.call({ type: "checkSecurity" });
  await h.settle();
  const h2 = await boot({ restart: { net: h.net, local: h.local } });
  await h2.settle();
  return h2;
}
/** Fires runtime.onStartup and waits (without triggering another check) for the startup check to finish. */
async function startup(h: H) {
  const before = h.local.m.get("ext:watchPersist");
  for (const l of h.listeners.startup) l();
  for (let i = 0; i < 100 && h.local.m.get("ext:watchPersist") === before; i++) await h.settle();
  await h.settle();
  return h.ok<any>({ type: "getSecurityAlerts" });
}
function takeover(h: H, key = FOREIGN) {
  const a = h.acct();
  a.retired.add(a.root.toLowerCase());
  a.epoch += 1n; a.I = key.I.toLowerCase(); a.root = key.root.toLowerCase(); a.leavesUsed = 1; a.pending = null;
  h.net.nonces.set(h.addr() + ":" + nonceKey(a.epoch, 0), 1n);
}
async function wipeWatch(h: H) {
  await h.core().putAppData("watch", "{}");
  h.session.m.delete("watchSnapshot");
  h.local.m.delete("ext:watchPersist");
}
function boundHash(h: H, root: string, q: number): string {
  for (const c of ["a", "b"]) {
    const v = h.local.m.get("core:qms-pq/leaf/" + root.slice(2).toLowerCase() + "/" + c);
    const m = typeof v === "string" ? JSON.parse(v).signed?.[q] : undefined;
    if (typeof m === "string") return m.replace(/^0x/, "").toLowerCase();
  }
  throw new Error("no bound hash for leaf " + q);
}
function landFinalize(h: H) {
  const a = h.acct(); const p = a.pending!;
  a.retired.add(a.root.toLowerCase()); a.epoch += 1n; a.I = p.I; a.root = p.root; a.leavesUsed = 1; a.pending = null;
  h.net.nonces.set(h.addr() + ":" + nonceKey(a.epoch, 0), 1n);
  const hash = boundHash(h, p.root, 0);
  h.net.block += 1n;
  h.net.landed.push({ sender: h.addr(), userOpHash: ("0x" + hash) as Hex, nonce: nonceKey(a.epoch, 0) << 64n, success: true, blockNumber: h.net.block });
}
async function finalizePending(h: H) {
  const p = await h.propose();
  expect(p.phase).toBe("proposed");
  h.net.now += h.acct().delay + 1;
  h.net.dropNext = 1;
  expect((await h.ok<any>({ type: "executeRotation" })).phase).toBe("finalize-pending");
  await h.settle();
}
const hex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

describe("R5-1 locked watch survives a browser restart", () => {
  it("re-arms the alarm, rebuilds the watch from disk and notifies a foreign proposal while locked", async () => {
    const h = await boot(); await h.setup();
    const id = h.account().id;
    await lock(h);
    const h2 = await restart(h);
    expect(h2.alarms.get("qms-security-watch")?.periodInMinutes).toBe(5);
    h.foreignPropose();
    const v = await startup(h2);
    expect(v.locked).toBe(true);
    expect(v.watching).toBe(true);
    // foreignPropose also burns the propose leaf, as a thief's proposal does.
    expect(kinds(v)).toEqual(["foreign-rotation", "leaf-burn"]);
    for (const a of v.alerts) expect(a.label).toMatch(/^Account 0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/);
    expect(notes(h2, id, "foreign-rotation")).toBe(1);
    expect(notes(h2, id, "leaf-burn")).toBe(1);
    expect(h2.badge.text).toBe("!");
  }, T);

  it("the periodic alarm alone (no popup, no unlock) catches key use elsewhere after a restart", async () => {
    const h = await boot(); await h.setup();
    const id = h.account().id;
    await lock(h);
    const h2 = await restart(h);
    h.burn(5, 6, 7);
    const v = await lockedView(h2);
    expect(kinds(v)).toEqual(["leaf-burn"]);
    expect(notes(h2, id, "leaf-burn")).toBe(1);
    expect(h2.badge.text).toBe("!");
  }, T);

  it("does not notify again after a restart for an alert it already notified", async () => {
    const h = await boot(); await h.setup();
    const id = h.account().id;
    h.foreignPropose();
    expect(kinds(await h.alerts())).toEqual(["foreign-rotation", "leaf-burn"]);
    expect(notes(h, id, "foreign-rotation")).toBe(1);
    await lock(h);
    const h2 = await restart(h);
    expect(h2.badge.text).toBe("!");
    expect(kinds(await startup(h2))).toEqual(["foreign-rotation", "leaf-burn"]);
    expect(kinds(await lockedView(h2))).toEqual(["foreign-rotation", "leaf-burn"]);
    expect(h2.notifications).toEqual([]);
  }, T);

  it("after the restart, unlocking puts the real label back on alerts raised while locked", async () => {
    const h = await boot(); await h.setup();
    await h.ok({ type: "renameAccount", id: h.account().id, label: "Cold store" });
    await h.alerts();
    await lock(h);
    const h2 = await restart(h);
    h.foreignPropose();
    await startup(h2);
    await unlock(h2);
    const v = await h2.alerts();
    expect(kinds(v)).toContain("foreign-rotation");
    for (const a of v.alerts) expect(a.label).toBe("Cold store");
  }, T);

  it("the on-disk copy holds no label, passphrase or key material", async () => {
    const h = await boot(); await h.setup();
    await h.ok({ type: "renameAccount", id: h.account().id, label: "Secret Label" });
    h.foreignPropose();
    await h.alerts();
    const p = persisted(h);
    expect(p?.v).toBe(1);
    const disk = JSON.stringify(p);
    expect(disk).not.toContain("Secret Label");
    expect(disk).not.toContain("Main");
    expect(disk.toLowerCase()).toContain(h.account().address.slice(2).toLowerCase());
    const all = JSON.stringify(Object.fromEntries(h.local.m));
    expect(all).not.toContain(PASS);
    expect(all).not.toContain("Secret Label");
    for (const k of h.account().keys) if (k.seed) expect(all.toLowerCase()).not.toContain(hex(k.seed));
    expect(all.toLowerCase()).not.toContain(RECIPIENT.slice(2).toLowerCase());
  }, T);

  it("turning the setting off deletes the copy, and the watch then stops at browser close", async () => {
    const h = await boot(); await h.setup();
    expect((await h.ok<any>({ type: "getSettings" })).watchAfterRestart).toBe(true);
    expect(persisted(h)).toBeTruthy();
    const s = await h.ok<any>({ type: "updateSettings", watchAfterRestart: false });
    expect(s.watchAfterRestart).toBe(false);
    expect(persisted(h)).toBeUndefined();
    await h.alerts();
    expect(persisted(h)).toBeUndefined();
    await lock(h);
    const h2 = await restart(h);
    h.foreignPropose();
    const v = await startup(h2);
    expect(v.watching).toBe(false);
    expect(v.alerts).toEqual([]);
    expect(h2.notifications).toEqual([]);
    await unlock(h2);
    await h2.alerts();
    await h2.ok({ type: "updateSettings", watchAfterRestart: true });
    expect(persisted(h2)?.accounts?.length).toBe(1);
  }, T);

  it("ignores a damaged or forged on-disk copy (fails closed, invents no accounts)", async () => {
    const h = await boot(); await h.setup();
    await lock(h);
    const h2 = await restart(h);
    const p = persisted(h2);
    h2.local.m.set("ext:watchPersist", { ...p, accounts: [{ id: "x", address: "not-an-address", pendingKey: null }] });
    h2.session.m.delete("watchSnapshot");
    h.foreignPropose();
    for (const l of h2.listeners.startup) l();
    await h2.settle(); await h2.settle();
    const v = await h2.ok<any>({ type: "checkSecurity" });
    expect(v.watching).toBe(false);
    expect(h2.notifications).toEqual([]);
  }, T);

  it("rejects the setting from a locked wallet", async () => {
    const h = await boot(); await h.setup();
    await lock(h);
    const r = await h.call({ type: "updateSettings", watchAfterRestart: false });
    expect(r.code).toBe("LOCKED");
    expect(persisted(h)).toBeTruthy();
  }, T);
});

describe("R5-1 R4-10/11/12 across a restart", () => {
  it("R4-12: key-changed without a baseline stays key-changed after a restart, notified once in total", async () => {
    const h = await boot(); await h.setup();
    const id = h.account().id;
    await wipeWatch(h);
    takeover(h);
    expect(kinds(await h.alerts())).toEqual(["key-changed"]);
    await lock(h);
    const h2 = await restart(h);
    expect(kinds(await startup(h2))).toEqual(["key-changed"]);
    expect(kinds(await lockedView(h2))).toEqual(["key-changed"]);
    expect(notes(h, id, "key-changed") + notes(h2, id, "key-changed")).toBe(1);
    expect(notes(h2, id, "leaf-burn")).toBe(0);
  }, T);

  it("R4-11: our pending finalize that lands while the browser was closed raises nothing, and unlock adopts it", async () => {
    const h = await boot(); await h.setup();
    await finalizePending(h);
    await lock(h);
    const h2 = await restart(h);
    landFinalize(h);
    expect(kinds(await startup(h2))).toEqual([]);
    expect(h2.notifications).toEqual([]);
    await unlock(h2);
    expect(kinds(await h2.alerts())).toEqual([]);
    expect((await h2.send()).ok).toBe(true);
    await h2.alerts();
  }, T);

  it("R4-11: a real takeover while the browser was closed still alerts", async () => {
    const h = await boot(); await h.setup();
    await finalizePending(h);
    await lock(h);
    const h2 = await restart(h);
    takeover(h);
    await startup(h2);
    expect(kinds(await lockedView(h2))).toContain("key-changed");
  }, T);

  it("R4-10: a not-held chain key at the same epoch alerts key-changed and survives a restart", async () => {
    const h = await boot(); await h.setup();
    const id = h.account().id;
    const k = (h.core() as any).s.data.accounts[0].keys.find((x: any) => x.status === "active");
    delete k.seed;
    expect(kinds(await h.alerts())).toEqual(["key-changed"]);
    // Restart straight away (no locked check in between: locking reloads the key, which ends this test-only state).
    await h.settle();
    const h2 = await boot({ restart: { net: h.net, local: h.local } });
    await h2.settle();
    expect(kinds(await h2.ok<any>({ type: "getSecurityAlerts" }))).toEqual(["key-changed"]);
    expect(h2.badge.text).toBe("!");
    expect(notes(h2, id, "key-changed")).toBe(0);
  }, T);
});

describe("R5-2 pending sends", () => {
  it("lists a send with no receipt, refuses release without an explicit confirm or while locked, then releases it only once the chain shows its key slot used", async () => {
    const h = await boot(); await h.setup();
    h.net.dropNext = 1;
    const s = await h.send();
    expect(s.ok).toBe(true);
    expect(s.data.status).toBe("pending");
    const list = await h.ok<any>({ type: "getPendingSends" });
    expect(list.items).toHaveLength(1);
    expect(BigInt(list.items[0].prefundWei)).toBeGreaterThan(0n);
    expect((await h.call({ type: "releasePendingSends" })).code).toBe("BAD_REQUEST");
    expect((await h.call({ type: "releasePendingSends", confirm: false })).code).toBe("BAD_REQUEST");
    expect((await h.call({ type: "releasePendingSends", confirm: "yes" })).code).toBe("BAD_REQUEST");
    await lock(h);
    expect((await h.call({ type: "releasePendingSends", confirm: true })).code).toBe("LOCKED");
    expect((await h.call({ type: "getPendingSends" })).code).toBe("LOCKED");
    await unlock(h);
    expect((await h.ok<any>({ type: "getPendingSends" })).items).toHaveLength(1);
    const still = await h.call<any>({ type: "releasePendingSends", confirm: true });
    expect(still.code).toBe("PENDING_MAY_LAND");
    expect(still.error).toBe("This send could still go through. Wait, or resend it.");
    expect((await h.ok<any>({ type: "getPendingSends" })).items).toHaveLength(1);
    h.net.markUsed(h.addr(), 0n, list.items[0].leaf);
    expect(await h.ok<any>({ type: "releasePendingSends", confirm: true })).toEqual({ released: 1 });
    expect((await h.ok<any>({ type: "getPendingSends" })).items).toHaveLength(0);
    expect(await h.ok<any>({ type: "releasePendingSends", confirm: true })).toEqual({ released: 0 });
  }, T);

  it("a pending send is held against funds in the next review", async () => {
    const h = await boot(); await h.setup();
    h.net.dropNext = 1;
    await h.send();
    const r = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    expect(BigInt(r.pendingHeldWei)).toBeGreaterThan(0n);
    expect(r.fundsProblem).toBeNull();
  }, T);
});

describe("R5-2 not enough funds vs couldn't read the balance", () => {
  it("too little QMS: insufficient, counts pending sends, and send refuses with INSUFFICIENT_FUNDS", async () => {
    const h = await boot(); await h.setup();
    h.net.dropNext = 1;
    await h.send();
    (h.net as any).accountFunds = async () => ({ balance: 1n, deposit: 0n });
    const r = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    expect(r.insufficient).toBe(true);
    expect(r.fundsProblem).toBe("insufficient");
    expect(BigInt(r.pendingHeldWei)).toBeGreaterThan(0n);
    const s = await h.call({ type: "send", reviewId: r.reviewId });
    expect(s.code).toBe("INSUFFICIENT_FUNDS");
    expect(s.error).toMatch(/Not enough QMS/);
  }, T);

  it("network failure while reading funds: unavailable (not 'insufficient'), and send refuses with FUNDS_UNAVAILABLE", async () => {
    const h = await boot(); await h.setup();
    // The RPC fails only for the funds read (FakeNet raises the core's CHAIN error, as an HTTP 503 does).
    const CoreErr = (await h.core().getAccountStatus("no-such-account").catch((e: any) => e)).constructor;
    expect(CoreErr.name).toBe("CoreError");
    (h.net as any).accountFunds = async () => { throw new CoreErr("CHAIN", "eth_getBalance: HTTP 503"); };
    const r = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    expect(r.insufficient).toBe(true);
    expect(r.fundsProblem).toBe("unavailable");
    const before = (await h.ok<any>({ type: "getAccountView" })).leaf.used;
    const s = await h.call({ type: "send", reviewId: r.reviewId });
    expect(s.code).toBe("FUNDS_UNAVAILABLE");
    expect(s.error).toMatch(/Couldn't read this account's balance/);
    expect((await h.ok<any>({ type: "getAccountView" })).leaf.used).toBe(before);
  }, T);

  it("a chain reader that cannot report funds is unavailable too", async () => {
    const h = await boot(); await h.setup();
    (h.net as any).accountFunds = undefined;
    const r = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    expect(r.fundsProblem).toBe("unavailable");
  }, T);
});

describe("R5-2 rotation proposal with no receipt", () => {
  it("reports propose-pending (not proposed), and trying again resends the same signed proposal", async () => {
    const h = await boot(); await h.setup();
    h.net.dropNext = 1;
    const p = await h.propose();
    expect(p.phase).toBe("propose-pending");
    expect(p.pending).toBe(true);
    expect(p.message).toMatch(/not confirmed on chain/);
    expect(p.message).toMatch(/sends the same signed proposal/);
    const used = (await h.ok<any>({ type: "getAccountView" })).leaf.used;
    const again = await h.ok<any>({ type: "executeRotation" });
    expect(again.resent).toBe(true);
    expect(again.message).toMatch(/sent your earlier signed request again unchanged/);
    expect((await h.ok<any>({ type: "getAccountView" })).leaf.used).toBe(used);
  }, T);
});

describe("R5-3 recipient lookalike (address poisoning)", () => {
  it("flags an address that matches a used one at both ends but differs in the middle", async () => {
    const h = await boot(); await h.setup();
    const poison = RECIPIENT.slice(0, 6) + "9".repeat(32) + RECIPIENT.slice(-4);
    const r = await h.ok<any>({ type: "reviewSend", to: poison, amount: "0.000001" });
    expect(r.warnings.newRecipient).toBe(true);
    expect(r.warnings.lookalike).toBe(true);
    const same = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    expect(same.warnings.lookalike).toBe(false);
    const other = await h.ok<any>({ type: "reviewSend", to: "0x" + "12".repeat(20), amount: "0.000001" });
    expect(other.warnings.lookalike).toBe(false);
  }, T);

  it("flags a lookalike of one of this wallet's own accounts", async () => {
    const h = await boot(); await h.setup();
    const own = h.account().address.toLowerCase();
    const mid = own.slice(6, -4).split("").map((c: string) => (c.toLowerCase() === "a" ? "b" : "a")).join("");
    const r = await h.ok<any>({ type: "reviewSend", to: own.slice(0, 6) + mid + own.slice(-4), amount: "0.000001" });
    expect(r.warnings.lookalike).toBe(true);
  }, T);
});

describe("R5-3 message senders", () => {
  it("ignores runtime messages that are not from the wallet's own pages", async () => {
    const h = await boot(); await h.setup();
    const bad = [
      { id: "other-extension", url: "chrome-extension://extid/popup.html" },
      { id: "extid", url: "https://evil.example/popup.html" },
      { id: "extid", url: "chrome-extension://extid/assets/injected.html" },
      { id: "extid", url: "chrome-extension://extid/popup.html", origin: "https://evil.example" },
      { id: "extid" },
    ];
    for (const sender of bad) {
      let answered = false;
      const handled = h.listeners.message.map((l) => l({ type: "getState" }, sender, () => { answered = true; }));
      await h.settle();
      expect(handled.every((x) => x === false)).toBe(true);
      expect(answered).toBe(false);
    }
  }, T);

  it("disconnects the progress port unless it comes from the wallet's own pages", async () => {
    const h = await boot();
    const mk = (sender: any) => { let cut = false; return { port: { name: "kdf-progress", sender, disconnect: () => { cut = true; }, onDisconnect: { addListener: () => undefined }, postMessage: () => undefined }, cut: () => cut }; };
    const evil = mk({ id: "extid", url: "https://evil.example/" });
    const other = mk({ id: "other", url: "chrome-extension://other/popup.html" });
    const good = mk({ id: "extid", url: "chrome-extension://extid/onboarding.html" });
    for (const p of [evil, other, good]) for (const l of h.listeners.connect) l(p.port);
    expect(evil.cut()).toBe(true);
    expect(other.cut()).toBe(true);
    expect(good.cut()).toBe(false);
  }, T);
});
