import { describe, expect, it } from "vitest";
import { MemoryStorage } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, PASS2, RECIPIENT, newWallet } from "./helpers/util.ts";

let ctr = 1n;
const v = () => ctr++;
const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return (e as any).code ?? String(e); } };

describe("encrypted backup (the only recovery path)", () => {
  it("import into a fresh device skips every leaf used on chain since the backup, plus the margin", async () => {
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    for (let i = 0; i < 3; i++) await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    const blob = await w.exportBackup(PASS2);
    expect((await w.getLeafStatus(a.id)).backupStale).toBe(false);
    for (let i = 0; i < 7; i++) await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    expect(blob).not.toContain(PASS2);

    const w2 = newWallet(new MemoryStorage(), net);
    const res = await w2.importBackup(blob, PASS2);
    expect(res.skipped).toEqual([]);
    expect(res.imported[0]).toMatchObject({ address: a.address, backupNext: 3, onchainMaxUsed: 9, nextLeaf: 10 + 16 });
    expect(w2.isLocked()).toBe(false);
    // R5-1: leaves 3..9 were signed after this backup by another holder of the key (here, the old device): flagged.
    const id2 = res.imported[0].id;
    await expect(w2.buildAndSend({ accountId: id2, to: RECIPIENT, valueWei: v() })).rejects.toMatchObject({ code: "FOREIGN_SIGNER" });
    expect((await w2.getForeignLeafAlert(id2)).flagged).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(await w2.acknowledgeForeignLeaves(id2)).toBe(7);
    const r = await w2.buildAndSend({ accountId: res.imported[0].id, to: RECIPIENT, valueWei: v() });
    expect(r.leaf).toBe(26);
    expect(r.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(w2.listAccounts()[0].label).toBe("Main");
    expect(blob).not.toContain("Main");
    expect(net.reuse).toEqual([]);
    w2.lock();
    const again = newWallet((w2 as any).storage, net);
    await again.unlock(PASS2);
    expect(again.listAccounts()[0].address).toBe(a.address);
  });

  it("the backup counter wins when it is ahead of the chain (signed but never included)", async () => {
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    net.dropNext = 2;
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    const blob = await w.exportBackup(PASS2);
    const w2 = newWallet(new MemoryStorage(), net);
    const res = await w2.importBackup(blob, PASS2);
    expect(res.imported[0]).toMatchObject({ backupNext: 3, onchainMaxUsed: 0, nextLeaf: 3 + 16 });
    await w2.buildAndSend({ accountId: res.imported[0].id, to: RECIPIENT, valueWei: v() });
    expect(net.reuse).toEqual([]);
  });

  it("wrong passphrase, tampering, a vault file, and an unreachable chain are all refused without writing anything", async () => {
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    await w.createAccount("Main");
    const blob = await w.exportBackup(PASS2);
    const st = new MemoryStorage();
    const w2 = newWallet(st, net);
    expect(await code(w2.importBackup(blob, PASS))).toBe("BAD_BACKUP");
    const e = JSON.parse(blob); const ct = Buffer.from(e.data.ct, "base64"); ct[10] ^= 1; e.data.ct = ct.toString("base64");
    expect(await code(w2.importBackup(JSON.stringify(e), PASS2))).toBe("BAD_BACKUP");
    const e2 = JSON.parse(blob); e2.meta.updatedAt = new Date(0).toISOString();
    expect(await code(w2.importBackup(JSON.stringify(e2), PASS2))).toBe("BAD_BACKUP");
    expect(await code(w2.importBackup((await (w as any).storage.get("qms-pq/vault"))!, PASS))).toBe("BAD_BACKUP");
    expect(await code(w2.importBackup("not json", PASS2))).toBe("BAD_BACKUP");
    net.offline = true;
    expect(await code(w2.importBackup(blob, PASS2))).toBe("CHAIN");
    expect(st.data.size).toBe(0);
    expect(await code(w.exportBackup("weak"))).toBe("WEAK_PASSPHRASE");
  });

  it("merges into an unlocked vault and requires unlocking first", async () => {
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    const a = await w.createAccount("Old phone");
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    const blob = await w.exportBackup(PASS2);

    const st = new MemoryStorage();
    const w2 = newWallet(st, net);
    await w2.createVault(PASS);
    const b = await w2.createAccount("Laptop");
    w2.lock();
    expect(await code(w2.importBackup(blob, PASS2))).toBe("LOCKED");
    await w2.unlock(PASS);
    const res = await w2.importBackup(blob, PASS2);
    expect(w2.listAccounts().map((x) => x.address).sort()).toEqual([a.address, b.address].sort());
    expect(res.imported[0].nextLeaf).toBe(1 + 16);
    expect(w2.listAccounts().every((x) => x.backupStale)).toBe(true);
    const again = await w2.importBackup(blob, PASS2);
    expect(again.imported[0].nextLeaf).toBe(17 + 16);
    expect(w2.listAccounts().length).toBe(2);
  });

  it("a backup older than a completed rotation cannot take over the account", async () => {
    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    const a = await w.createAccount("Main");
    await w.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: v() });
    const old = await w.exportBackup(PASS2);
    await w.planRotation(a.id);
    await w.exportBackup(PASS2);
    expect((await w.executeRotation(a.id)).phase).toBe("proposed");
    net.now += 172800;
    expect((await w.executeRotation(a.id)).phase).toBe("finalized");
    const w2 = newWallet(new MemoryStorage(), net);
    const res = await w2.importBackup(old, PASS2);
    expect(res.imported).toEqual([]);
    expect(res.skipped[0].address).toBe(a.address);
  });
});
