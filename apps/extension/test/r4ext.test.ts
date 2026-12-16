
// RECHECK4 extension fixes: R4-10, R4-11, R4-12. Real background worker + real WalletCore over FakeNet (test/harness.ts).
import { describe, expect, it } from "vitest";
import { boot, FOREIGN, PASS } from "./harness";
import { nonceKey } from "../../../packages/wallet-core/src/userop.ts";
type Hex = `0x${string}`;

const T = 90_000;
type H = Awaited<ReturnType<typeof boot>>;
const kinds = (v: any) => v.alerts.map((a: any) => a.kind).sort();
const notes = (h: H, id: string, kind: string) => h.notifications.filter((n) => n.id === "qms-watch:" + id + ":" + kind).length;
const lock = (h: H) => h.ok({ type: "lock" });
const unlock = (h: H) => h.ok({ type: "unlock", passphrase: PASS });
const lockedView = async (h: H) => { await h.fireAlarm(); return h.ok<any>({ type: "getSecurityAlerts" }); };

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
async function toReady(h: H) {
  const p = await h.propose();
  expect(p.phase).toBe("proposed");
  h.net.now += h.acct().delay + 1;
}
/** The pending finalize lands on chain later, without this wallet seeing a receipt. */
function landFinalize(h: H) {
  const a = h.acct(); const p = a.pending;
  a.retired.add(a.root.toLowerCase()); a.epoch += 1n; a.I = p.I; a.root = p.root; a.leavesUsed = 1; a.pending = null;
  h.net.nonces.set(h.addr() + ":" + nonceKey(a.epoch, 0), 1n);
  // R4-03: the landed UserOperationEvent carries the userOpHash this wallet bound to leaf 0 of the new key.
  const hash = boundHash(h, p.root, 0);
  h.net.block += 1n;
  h.net.landed.push({ sender: h.addr(), userOpHash: ("0x" + hash) as Hex, nonce: nonceKey(a.epoch, 0) << 64n, success: true, blockNumber: h.net.block });
}
function boundHash(h: H, root: string, q: number): string {
  for (const c of ["a", "b"]) {
    const v = h.local.m.get("core:qms-pq/leaf/" + root.slice(2).toLowerCase() + "/" + c);
    const m = typeof v === "string" ? JSON.parse(v).signed?.[q] : undefined;
    if (typeof m === "string") return m.replace(/^0x/, "").toLowerCase();
  }
  throw new Error("no bound hash for leaf " + q);
}
async function finalizePending(h: H) {
  await toReady(h);
  h.net.dropNext = 1;
  expect((await h.ok<any>({ type: "executeRotation" })).phase).toBe("finalize-pending");
  await h.settle();
}

describe("R4-10 keyHeld branch of the B-04 check", () => {
  it("alerts key-changed when the chain key is not held at the same epoch (keyHeldKnown is computed, not a Promise)", async () => {
    const h = await boot(); await h.setup();
    const k = (h.core() as any).s.data.accounts[0].keys.find((x: any) => x.status === "active");
    delete k.seed;
    const st = await h.core().getAccountStatus(h.account().id);
    expect(st.keyHeld).toBe(false);
    const v = await h.alerts();
    expect(kinds(v)).toEqual(["key-changed"]);
    expect(notes(h, h.account().id, "key-changed")).toBe(1);
  }, T);
});

describe("R4-11 pending finalize that lands later", () => {
  it("unlocked: adopts our landed key, raises no key-changed alert, and sends work", async () => {
    const h = await boot(); await h.setup();
    await finalizePending(h);
    landFinalize(h);
    const v = await h.alerts();
    expect(kinds(v)).toEqual([]);
    expect(notes(h, h.account().id, "key-changed")).toBe(0);
    const s = await h.send();
    expect(s.ok).toBe(true);
    expect(s.data.status).toBe("included");
    await h.settle();
    expect(kinds(await h.alerts())).toEqual([]);
    const leaf = await h.core().getLeafStatus(h.account().id);
    expect(leaf.epoch).toBe(Number(h.acct().epoch));
  }, T);

  it("unlocked: leaf-burn checks apply to the new key after the pending finalize landed", async () => {
    const h = await boot(); await h.setup();
    await finalizePending(h);
    landFinalize(h);
    await h.alerts();
    h.burn(300, 301);
    const v = await h.alerts();
    expect(kinds(v)).toEqual(["leaf-burn"]);
  }, T);

  it("locked: the landed finalize of our own key raises no key-changed alert, and unlock adopts it", async () => {
    const h = await boot(); await h.setup();
    await finalizePending(h);
    await lock(h);
    landFinalize(h);
    const v = await lockedView(h);
    expect(kinds(v)).toEqual([]);
    expect(notes(h, h.account().id, "key-changed")).toBe(0);
    await unlock(h);
    expect(kinds(await h.alerts())).toEqual([]);
    const s = await h.send();
    expect(s.ok).toBe(true);
  }, T);

  it("a real takeover after a finalize-pending still alerts (unlocked and locked)", async () => {
    const h = await boot(); await h.setup();
    await finalizePending(h);
    takeover(h);
    expect(kinds(await h.alerts())).toEqual(["key-changed"]);
    await lock(h);
    expect(kinds(await lockedView(h))).toEqual(["key-changed"]);
  }, T);

  it("a real takeover while locked after a finalize-pending still alerts", async () => {
    const h = await boot(); await h.setup();
    await finalizePending(h);
    await lock(h);
    takeover(h);
    expect(kinds(await lockedView(h))).toContain("key-changed");
  }, T);
});

describe("R4-12 locked key-changed without a baseline", () => {
  it("keeps key-changed while locked instead of relabelling it leaf-burn, and notifies once", async () => {
    const h = await boot(); await h.setup();
    const id = h.account().id;
    await wipeWatch(h);
    takeover(h);
    expect(kinds(await h.alerts())).toEqual(["key-changed"]);
    await lock(h);
    expect(kinds(await lockedView(h))).toEqual(["key-changed"]);
    expect(kinds(await lockedView(h))).toEqual(["key-changed"]);
    await unlock(h);
    expect(kinds(await h.alerts())).toEqual(["key-changed"]);
    expect(notes(h, id, "key-changed")).toBe(1);
    expect(notes(h, id, "leaf-burn")).toBe(0);
  }, T);
});
