// Regression for QMS-02 (ported from the review's PoC): importBackup must not restart the PENDING key at leaf 0.
// A finalize signed with pending-key leaf 0 that the bundler accepted but did not include is recorded in the
// backup (pending next = 1). The restored device must skip past it (backup next + margin) and keep the binding.
import { describe, expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

describe("QMS-02: pending-key leaf state on backup import", () => {
  it("a restored device never re-signs a pending-key leaf the backup already used", async () => {
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    expect((await w.executeRotation(a.id)).phase).toBe("proposed");
    net.now += 172800;

    net.dropNext = 1;
    const fin1 = await w.executeRotation(a.id);
    expect(fin1.send).toMatchObject({ status: "pending", leaf: 0 });
    const blob = await w.exportBackup(PASS2);

    net.maxFee = 2_000_000_000n;
    const w2 = newWallet(new MemoryStorage(), net);
    const res = await w2.importBackup(blob, PASS2);
    const fin2 = await w2.executeRotation(res.imported[0].id);
    // R5 review: the backup's stored finalize binds leaf 0 and is resent unchanged (same hash), so no new leaf is signed.
    expect(fin2.send).toMatchObject({ leaf: 0, userOpHash: fin1.send!.userOpHash, rebroadcast: true });
    expect(fin2.phase).toBe("finalized");
    expect(net.reuse).toEqual([]);
  });

  it("keeps the backup's pending-key bindings and adds the random skip with production settings", async () => {
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    await w.executeRotation(a.id);
    net.now += 172800;
    net.dropNext = 1;
    await w.executeRotation(a.id);
    const blob = await w.exportBackup(PASS2);
    const w2 = newWallet(new MemoryStorage(), net, { restoreSkipSpan: 128 });
    await w2.importBackup(blob, PASS2);
    const s = (w2 as any).s;
    const pend = s.data.accounts[0].keys.find((k: any) => k.status === "pending");
    const st = (await s.leaves.load(pend.root.slice(2))).state;
    expect(st.next).toBeGreaterThanOrEqual(17);
    expect(st.next).toBeLessThan(17 + 128);
    expect(Object.keys(st.signed)).toContain("0");
  });
});
