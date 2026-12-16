// R4-03 regression: a thief op that lands on a leaf this wallet signed is foreign, unlocked and locked.
import { describe, expect, it } from "vitest";
import { boot } from "./harness";
import { encodeFunctionData } from "../../../packages/wallet-core/node_modules/viem/_esm/index.js";
import { ACCOUNT_ABI, userOpHash } from "../../../packages/wallet-core/src/userop.ts";

const kinds = (v: any) => v.alerts.map((a: any) => a.kind).sort();
const T = 60_000;
const STEAL = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: ["0x00000000000000000000000000000000000000bb", 5n * 10n ** 14n, "0x"] });

/** The next owner sends are front-run: the thief lands its own op on the same leaf first, and ours is never included. */
function frontRun(h: any, n: number) {
  const orig = h.net.send.bind(h.net);
  let armed = n, inThief = false;
  const stolen: number[] = [];
  h.net.send = async (op: any) => {
    if (inThief || armed <= 0 || (op.nonce >> 96n) !== 0n) return orig(op);
    armed--;
    const q = Number((op.nonce >> 64n) & 0xffffffffn);
    inThief = true;
    try { await h.thief(q, STEAL); stolen.push(q); } finally { inThief = false; }
    return userOpHash({ ...op, signature: "0x" }, 19480);
  };
  return { stolen, restore: () => { h.net.send = orig; } };
}

describe("R4-03: same-leaf front-run is attributed by userOpHash", () => {
  it("unlocked: a thief op on a leaf the owner signed raises leaf-burn; the owner's own sends do not", async () => {
    const h = await boot(); await h.setup();
    expect((await h.send()).ok).toBe(true);
    expect(kinds(await h.alerts())).toEqual([]);
    const f = frontRun(h, 2);
    await h.send();
    // R5-1: the core flags the front-run leaf and pauses ordinary sends, so the second send is refused before signing.
    const second = await h.send();
    f.restore();
    await h.settle();
    expect(second.code).toBe("FOREIGN_SIGNER");
    expect(f.stolen.length).toBe(1);
    const u = await h.core().getLeafUsage(h.account().id);
    expect(u.foreign).toEqual(f.stolen);
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
  }, T);

  it("locked: a thief op on a leaf the owner signed raises leaf-burn", async () => {
    const h = await boot(); await h.setup();
    await h.ok({ type: "lock" });
    await h.fireAlarm();
    expect(kinds(await h.ok<any>({ type: "getSecurityAlerts" }))).toEqual([]);
    // The owner signed leaf L before locking and the op is still pending; the thief lands on L while locked.
    await h.ok({ type: "unlock", passphrase: "orbit-Lantern-47-quiet-Harbor-x9" });
    h.net.dropNext = 1;
    const r = await h.send();
    expect(r.data.status).toBe("pending");
    await h.thief(r.data.leaf, STEAL); // the test can only sign as the thief while the vault is unlocked
    await h.ok({ type: "lock" });
    await h.fireAlarm();
    expect(kinds(await h.ok<any>({ type: "getSecurityAlerts" }))).toEqual(["leaf-burn"]);
  }, T);

  it("locked: the owner's own landed sends raise no alert", async () => {
    const h = await boot(); await h.setup();
    expect((await h.send()).ok).toBe(true);
    await h.ok({ type: "lock" });
    await h.fireAlarm();
    expect(kinds(await h.ok<any>({ type: "getSecurityAlerts" }))).toEqual([]);
  }, T);

  it("locked: if the landed UserOps cannot be read, an existing leaf-burn alert is kept", async () => {
    const h = await boot(); await h.setup();
    await h.thief(700, STEAL);
    expect(kinds(await h.alerts())).toEqual(["leaf-burn"]);
    await h.ok({ type: "lock" });
    h.hooks.landedReadError = new Error("HTTP 429");
    await h.fireAlarm();
    expect(kinds(await h.ok<any>({ type: "getSecurityAlerts" }))).toContain("leaf-burn");
  }, T);
});
