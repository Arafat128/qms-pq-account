// Step B: every safety error blocks sending, and the background refuses a direct message on its own.
import { describe, expect, it } from "vitest";
import { boot, PASS, RECIPIENT } from "./harness";
import { ACCOUNT_ABI } from "@qms-pq/wallet-core";
import { encodeFunctionData } from "../../../packages/wallet-core/node_modules/viem/_esm/index.js";

const STEAL = encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execute", args: ["0x00000000000000000000000000000000000000bb", 5n * 10n ** 14n, "0x"] });

const T = 120_000;
type H = Awaited<ReturnType<typeof boot>>;
const STEAL_LEAF = 700;
async function backupDone(h: any) {
  const first = await h.call({ type: "executeRotation" });
  expect(first.code).toBe("BACKUP_REQUIRED");
  await h.ok({ type: "exportBackup", passphrase: PASS });
  await h.ok({ type: "confirmBackup" });
}
const used = async (h: H) => { let n = 0; for (const [k, v] of h.local.m) if (String(k).includes("qms-pq/leaf/") && typeof v === "string") n += Object.keys(JSON.parse(v).signed ?? {}).length; return n; };
const review = (h: H, amount = "0.000001") => h.call<any>({ type: "reviewSend", to: RECIPIENT, amount });

/** Review, then send straight to the background. Returns the refusal code of whichever step refused, and checks no key was used. */
async function directSend(h: H, amount = "0.000001", extra: Record<string, unknown> = {}) {
  const before = await used(h);
  const sentBefore = h.net.sent.length;
  const r = await review(h, amount);
  let code = r.ok ? undefined : r.code;
  if (r.ok) {
    const s = await h.call<any>({ type: "send", reviewId: r.data.reviewId, ...extra });
    code = s.ok ? "SENT" : s.code;
  }
  expect(await used(h), "code " + code + " review " + JSON.stringify(r).slice(0, 300)).toBe(before);
  expect(h.net.sent.length, "sent " + sentBefore + "->" + h.net.sent.length + " review " + JSON.stringify(r)).toBe(sentBefore);
  return code;
}

describe("Step B safety audit: the background refuses sends on its own while a safety state is open", () => {
  it("FOREIGN_SIGNER: a foreign key use pauses direct sends; only the exact-list confirm resumes them", async () => {
    const h = await boot(); await h.setup();
    await h.thief(STEAL_LEAF, STEAL);
    await h.ok({ type: "lock" });
    await h.ok({ type: "unlock", passphrase: PASS });
    expect(await directSend(h)).toBe("FOREIGN_SIGNER");
    expect(await directSend(h, "0.000001", { confirm: true, force: true })).toBe("BAD_REQUEST");
    expect(await directSend(h)).toBe("FOREIGN_SIGNER");
    expect((await h.call({ type: "acknowledgeForeignLeaves", leaves: [], confirm: true })).ok).toBe(false);
    expect(await directSend(h)).toBe("FOREIGN_SIGNER");
    await h.ok({ type: "acknowledgeForeignLeaves", leaves: [STEAL_LEAF], confirm: true });
    const r = await review(h);
    expect((await h.call({ type: "send", reviewId: r.data.reviewId })).ok).toBe(true);
  }, T);

  it("LEAF_UNVERIFIED: key use the logs can't attribute pauses direct sends", async () => {
    const h = await boot(); await h.setup();
    h.net.dropNext = 1;
    const p = await h.send();
    expect(p.data.status).toBe("pending");
    await h.net.send(h.net.sent[h.net.sent.length - 1]);
    const realLogs = h.net.landedUserOps.bind(h.net);
    (h.net as any).landedUserOps = async () => { throw new Error("logs unavailable"); };
    await h.core().reconcilePendingSends(h.account().id);
    expect((await h.ok<any>({ type: "getForeignLeafAlert" })).unverified).toContain(p.data.leaf);
    expect(await directSend(h)).toBe("LEAF_UNVERIFIED");
    (h.net as any).landedUserOps = realLogs;
  }, T);

  it("LEAF_STATE: damaged key records pause direct sends until Recover from chain", async () => {
    const h = await boot(); await h.setup();
    for (const k of [...h.local.m.keys()]) if (String(k).includes("qms-pq/leaf/")) h.local.m.delete(k);
    const h2 = await boot({ restart: { net: h.net, local: h.local } });
    await h2.ok({ type: "unlock", passphrase: PASS });
    expect((await h2.ok<any>({ type: "getRotation" })).leafStateDamaged).toBe(true);
    expect(await directSend(h2)).toBe("LEAF_STATE");
    await h2.ok({ type: "recoverLeafState" });
    expect(await directSend(h2)).not.toBe("LEAF_STATE");
  }, T);

  it("FEE_CHANGED: a fee that rose after the quote refuses the send and signs nothing", async () => {
    const h = await boot(); await h.setup();
    const r = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    let calls = 0;
    const base = h.net.maxFee;
    h.net.gasPrice = async () => (++calls === 1 ? { maxFeePerGas: base, maxPriorityFeePerGas: base } : { maxFeePerGas: base * 2n, maxPriorityFeePerGas: base });
    const before = await used(h);
    const s = await h.call<any>({ type: "send", reviewId: r.reviewId });
    expect(s.code).toBe("FEE_CHANGED");
    expect(await used(h)).toBe(before);
  }, T);

  it("FEE_CHANGED on a rotation: signing a new step needs the explicit allowNewLeaf flag, and a crafted value is rejected", async () => {
    const h = await boot(); await h.setup();
    expect((await h.call({ type: "executeRotation", allowNewLeaf: "yes" })).code).toBe("BAD_REQUEST");
    expect((await h.call({ type: "executeRotation", allowNewLeaf: false })).code).toBe("BAD_REQUEST");
  }, T);

  it("GAS_LIMIT: a finalize whose bundler estimate is above the rotation gas ceiling is refused and signs nothing", async () => {
    const h = await boot(); await h.setup();
    await backupDone(h);
    expect((await h.ok<any>({ type: "executeRotation" })).phase).toBe("proposed");
    h.net.now += 172800;
    const before = await used(h);
    const sent = h.net.sent.length;
    h.net.estimate = async () => ({ callGasLimit: 50_000n, verificationGasLimit: 600_001n, preVerificationGas: 60_000n });
    const r = await h.call<any>({ type: "executeRotation" });
    expect(r.code, JSON.stringify(r)).toBe("GAS_LIMIT");
    expect(r.error).toMatch(/more gas than your account allows/);
    expect(h.net.sent.length).toBe(sent);
    expect(await used(h)).toBe(before);
  }, T);

  it("ROTATION_GAS_CAPPED and CANCEL_GAS_CAPPED: refused, nothing signed", async () => {
    const h = await boot(); await h.setup();
    await backupDone(h);
    const before = await used(h);
    h.net.maxFee = 10n ** 13n;
    expect((await h.call({ type: "executeRotation" })).code).toBe("ROTATION_GAS_CAPPED");
    h.foreignPropose();
    expect((await h.call({ type: "cancelRotation" })).code).toBe("CANCEL_GAS_CAPPED");
    expect(await used(h)).toBe(before);
  }, T);

  it("INSUFFICIENT_FUNDS: a balance that can't cover the send refuses the direct send", async () => {
    const h = await boot(); await h.setup();
    (h.net as any).accountFunds = async () => ({ balance: 0n, deposit: 0n });
    expect(await directSend(h)).toBe("INSUFFICIENT_FUNDS");
  }, T);

  it("PREFUND_UNAVAILABLE: an unreadable balance refuses the direct send", async () => {
    const h = await boot(); await h.setup();
    (h.net as any).accountFunds = async () => { throw new TypeError("Failed to fetch"); };
    expect(await directSend(h)).toBe("FUNDS_UNAVAILABLE");
  }, T);

  it("a balance that drops after the review is still refused by the send itself", async () => {
    const h = await boot(); await h.setup();
    const r = await h.ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    expect(r.insufficient).toBe(false);
    (h.net as any).accountFunds = async () => ({ balance: 0n, deposit: 0n });
    const before = await used(h);
    const s = await h.call<any>({ type: "send", reviewId: r.reviewId });
    expect(s.code).toBe("INSUFFICIENT_FUNDS");
    expect(await used(h)).toBe(before);
  }, T);
});

describe("Step B: releasing pending sends only when the chain proves they can no longer land", () => {
  it("a direct release message is refused while the send could still go through, and the send stays held", async () => {
    const h = await boot(); await h.setup();
    h.net.dropNext = 1;
    const p = await h.send();
    expect(p.data.status).toBe("pending");
    const r = await h.call<any>({ type: "releasePendingSends", confirm: true });
    expect(r.code).toBe("PENDING_MAY_LAND");
    expect(r.error).toBe("This send could still go through. Wait, or resend it.");
    expect((await h.ok<any>({ type: "getPendingSends" })).items).toHaveLength(1);
    expect((await h.call({ type: "releasePendingSends", confirm: true, force: true })).code).toBe("BAD_REQUEST");
  }, T);

  it("releases once the leaf is used on chain by another op, and the leaf stays used", async () => {
    const h = await boot(); await h.setup();
    h.net.dropNext = 1;
    const p = await h.send();
    expect(p.data.status).toBe("pending");
    h.net.markUsed(h.addr(), 0n, p.data.leaf);
    const before = await used(h);
    expect(await h.ok<any>({ type: "releasePendingSends", confirm: true })).toEqual({ released: 1 });
    expect((await h.ok<any>({ type: "getPendingSends" })).items).toHaveLength(0);
    expect(await used(h)).toBe(before);
    expect(before).toBeGreaterThan(0);
  }, T);
});

describe("Damaged pending-send record: Recover from chain", () => {
  const ledgerKey = (h: H) => [...h.local.m.keys()].find((k) => String(k).includes("_pending:")) as string | undefined;
  it("sends pause with a recover hint, and recoverPendingLedger rebuilds the hold without releasing it", async () => {
    const h = await boot(); await h.setup();
    h.net.dropNext = 1;
    const p = await h.send();
    expect(p.data.status).toBe("pending");
    const key = ledgerKey(h)!;
    expect(key).toBeTruthy();
    const raw = h.local.m.get(key) as string;
    h.local.m.set(key, raw.replace(/"ct":"(.)/, (_m, c) => '"ct":"' + (c === "A" ? "B" : "A")));
    const s = await review(h);
    expect(s.code).toBe("PENDING_RECORD_DAMAGED");
    expect(s.error).toMatch(/Recover from chain/);
    expect((await h.call({ type: "releasePendingSends", confirm: true })).code).toBe("PENDING_RECORD_DAMAGED");
    const rec = await h.ok<any>({ type: "recoverPendingLedger" });
    expect(rec).toMatchObject({ rebuilt: true, held: 1 });
    expect((await h.ok<any>({ type: "getPendingSends" })).items.map((x: any) => x.userOpHash)).toEqual([p.data.userOpHash]);
    expect((await h.call({ type: "releasePendingSends", confirm: true })).code).toBe("PENDING_MAY_LAND");
    expect((await review(h)).ok).toBe(true);
  }, T);

  it("recoverPendingLedger needs an unlocked wallet", async () => {
    const h = await boot(); await h.setup();
    await h.ok({ type: "lock" });
    expect((await h.call({ type: "recoverPendingLedger" })).code).toBe("LOCKED");
  }, T);
});
