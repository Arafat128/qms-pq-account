import { describe, expect, it } from "vitest";
import { MemoryStorage, STORAGE_KEYS } from "../src/storage.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, newWallet } from "./helpers/util.ts";

describe("encrypted app-data sidecar (QMS-05)", () => {
  it("round-trips, never stores plaintext, and survives lock/unlock", async () => {
    const storage = new MemoryStorage(), net = new FakeNet();
    const w = newWallet(storage, net);
    await w.createVault(PASS);
    const secret = JSON.stringify([{ to: "0x00000000000000000000000000000000000000aa", valueWei: "123456789" }]);
    await w.putAppData("activity:abc", secret);
    expect(await w.getAppData("activity:abc")).toBe(secret);
    expect(await w.getAppData("missing")).toBeNull();
    const raw = [...storage.data.values()].join("");
    expect(raw).not.toContain("123456789");
    expect(raw).not.toContain("00000000aa");
    w.lock();
    await expect(w.getAppData("activity:abc")).rejects.toMatchObject({ code: "LOCKED" });
    const w2 = newWallet(storage, net);
    await w2.unlock(PASS);
    expect(await w2.getAppData("activity:abc")).toBe(secret);
  });

  it("rejects tampering, a record moved to another name, and bad names", async () => {
    const storage = new MemoryStorage();
    const w = newWallet(storage, new FakeNet());
    await w.createVault(PASS);
    await w.putAppData("recipients", "[]");
    await w.putAppData("activity:x", "[1]");
    const rec = JSON.parse(storage.data.get(STORAGE_KEYS.app("recipients"))!);
    rec.ct = rec.ct.slice(0, -4) + (rec.ct.endsWith("AAAA") ? "BBBB" : "AAAA");
    storage.data.set(STORAGE_KEYS.app("recipients"), JSON.stringify(rec));
    await expect(w.getAppData("recipients")).rejects.toMatchObject({ code: "CORRUPTED" });
    storage.data.set(STORAGE_KEYS.app("recipients"), storage.data.get(STORAGE_KEYS.app("activity:x"))!);
    await expect(w.getAppData("recipients")).rejects.toMatchObject({ code: "CORRUPTED" });
    await expect(w.putAppData("../vault", "x")).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
