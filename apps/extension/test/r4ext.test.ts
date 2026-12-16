
// RECHECK4 extension fixes: R4-10, R4-11, R4-12. Real background worker + real WalletCore over FakeNet (test/harness.ts).
import { describe, expect, it } from "vitest";
import { boot, FOREIGN, PASS } from "./harness";
import { nonceKey } from "../../../packages/wallet-core/src/userop.ts";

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
