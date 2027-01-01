import { describe, expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { bundlerTxGasBound } from "../src/userop.ts";
import { BUNDLER_EXECUTOR_GAS_MULTIPLIER, MAX_GAS_PER_OP } from "../src/constants.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, RECIPIENT, newWallet } from "./helpers/util.ts";

const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };

/** Live Alto estimates for a first send (deploy + transfer) of a fresh PQAccountV2.2 account, from the bundler log. */
const LIVE_DEPLOY_ESTIMATE = { callGasLimit: 23_647n, verificationGasLimit: 5_124_735n, preVerificationGas: 92_686n };

async function fresh(est = LIVE_DEPLOY_ESTIMATE) {
  const net = new FakeNet();
  net.estimate = async () => ({ ...est });
  const w = newWallet(new MemoryStorage(), net);
  await w.createVault(PASS);
  const a = await w.createAccount("Main");
  return { net, w, a };
}
const bound = (op: Parameters<typeof bundlerTxGasBound>[0]) => bundlerTxGasBound(op, BUNDLER_EXECUTOR_GAS_MULTIPLIER);

describe("per-UserOp gas cap aligned with the bundler's 7M limit", () => {
  it("lets the first send of a fresh wallet deploy the account (~5.12M verification gas) with full margins", async () => {
    const { net, w, a } = await fresh();
    const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(q.deploysAccount).toBe(true);
    expect([q.verificationGasLimit, q.callGasLimit, q.preVerificationGas]).toEqual([6_149_682n, 28_376n, 92_686n]);
    expect(q.totalGas).toBe(6_270_744n);
    const r = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(r).toMatchObject({ status: "included", deployedAccount: true });
    const op = net.sent.at(-1)!;
    expect(op.factory).toBeDefined();
    expect(bound(op) <= MAX_GAS_PER_OP).toBe(true);
  });

  it("shrinks the margins, never below the estimate, when only the margins would exceed the bundler limit", async () => {
    const est = { callGasLimit: 23_647n, verificationGasLimit: 6_000_000n, preVerificationGas: 92_686n };
    const { net, w, a } = await fresh(est);
    const q = await w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    expect(q.verificationGasLimit < (est.verificationGasLimit * 12n) / 10n).toBe(true);
    expect(q.verificationGasLimit >= est.verificationGasLimit).toBe(true);
    expect(q.callGasLimit >= est.callGasLimit).toBe(true);
    expect(q.preVerificationGas >= est.preVerificationGas).toBe(true);
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("included");
    expect(bound(net.sent.at(-1)!) <= MAX_GAS_PER_OP).toBe(true);
  });

  it("fails GAS_LIMIT (not the fee-cost GAS_CAP) before signing when the raw estimate itself exceeds the bundler limit", async () => {
    const { net, w, a } = await fresh({ callGasLimit: 23_647n, verificationGasLimit: 6_800_000n, preVerificationGas: 92_686n });
    expect(await code(w.estimate({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("GAS_LIMIT");
    expect(await code(w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }))).toBe("GAS_LIMIT");
    expect(net.sent.length).toBe(0);
    expect((await w.getLeafStatus(a.id)).used).toBe(0);
  });

  it("refuses before signing when the balance cannot cover the prefund, and passes when it can", async () => {
    const { net, w, a } = await fresh();
    let funds = 0n;
    (net as any).accountFunds = async () => ({ balance: funds, deposit: 0n });
    const err = await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n }).catch((e) => e);
    expect(err.code).toBe("INSUFFICIENT_FUNDS");
    expect(err.message).toMatch(/insufficient funds/);
    expect(net.sent.length).toBe(0);
    expect((await w.getLeafStatus(a.id)).used).toBe(0);
    funds = 6_270_744n * 1_000_000_000n + 1n; // exactly the prefund at the fake 1 gwei fee, plus the 1 wei value
    expect((await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n })).status).toBe("included");
    const { w: w2, a: a2, net: net2 } = await fresh();
    (net2 as any).accountFunds = async () => ({ balance: 6_270_744n * 1_000_000_000n, deposit: 0n }); // one wei short of prefund + value
    expect(await code(w2.buildAndSend({ accountId: a2.id, to: RECIPIENT, valueWei: 1n }))).toBe("INSUFFICIENT_FUNDS");
    expect(net2.sent.length).toBe(0);
  });
});

describe("cancel gas comes from the bundler estimate", () => {
  it("estimates a cancel, adds the margin, and clamps preVerificationGas to the shared minimum", async () => {
    const { net, w, a } = await fresh({ callGasLimit: 50_000n, verificationGasLimit: 400_000n, preVerificationGas: 60_000n });
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    await w.planRotation(a.id);
    await w.exportBackup(PASS);
    await w.executeRotation(a.id).catch(() => null);
    const acct = [...net.accounts.values()][0];
    if (!acct.pending) {
      acct.pending = { I: ("0x" + "11".repeat(16)) as any, root: ("0x" + "22".repeat(32)) as any, executeAfter: net.now + 1 };
    }
    let estimates = 0;
    const orig = net.estimate.bind(net);
    net.estimate = async () => { estimates++; return orig(); };
    const res = await w.cancelRotation(a.id).catch((e) => e);
    const last = net.sent.at(-1)!;
    expect(estimates).toBeGreaterThan(0);
    expect((res as any).status ?? (res as any).code).toBe("included");
    expect([last.verificationGasLimit, last.callGasLimit, last.preVerificationGas]).toEqual([480_000n, 60_000n, 90_005n]);
  });
});