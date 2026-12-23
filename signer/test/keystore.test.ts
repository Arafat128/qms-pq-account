import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LmsKeystore, testSeed } from "../src/keystore.ts";
import { lmsVerify } from "../src/lms.ts";

const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "lms-ks-"));
  return LmsKeystore.generate(dir, { seed: testSeed("ks"), I: testSeed("ks/I").subarray(0, 16), testOnly: true });
};
const ks = fresh();
const m1 = Buffer.alloc(32, 1), m2 = Buffer.alloc(32, 2);

test("reserve advances and persists the index before any signature exists", () => {
  const q = ks.reserve();
  assert.equal(q, 0);
  const onDisk = JSON.parse(readFileSync(join(ks.dir, "state.json"), "utf8"));
  assert.equal(onDisk.next, 1);
  assert.equal(LmsKeystore.open(ks.dir).reserve(), 1);
});

test("sign records the message on disk and the signature verifies", () => {
  const sig = ks.sign(0, m1);
  assert.equal(lmsVerify(ks.publicKey, m1, sig), true);
  assert.equal(JSON.parse(readFileSync(join(ks.dir, "state.json"), "utf8")).signed["0"], m1.toString("hex"));
});

test("a used index is never re-signed for a different message (even after reopen)", () => {
  assert.throws(() => ks.sign(0, m2), /already signed a different message/);
  assert.throws(() => LmsKeystore.open(ks.dir).sign(0, m2), /already signed a different message/);
});

test("re-requesting the identical message on the same index returns the identical signature", () => {
  assert.deepEqual(ks.sign(0, m1), ks.sign(0, m1));
});

test("an index that was not reserved cannot be signed", () => {
  assert.throws(() => ks.sign(5, m1), /not reserved/);
});

test("signNext uses a fresh index each time", () => {
  const a = ks.signNext(m2), b = ks.signNext(m2);
  assert.notEqual(a.q, b.q);
  assert.equal(lmsVerify(ks.publicKey, m2, a.sig) && lmsVerify(ks.publicKey, m2, b.sig), true);
});

test("a concurrent signer is refused while the lock is held", () => {
  writeFileSync(join(ks.dir, "signer.lock"), "");
  assert.throws(() => ks.reserve(), /locked/);
});

test("exhausted key refuses to sign", () => {
  const k = fresh();
  const p = join(k.dir, "state.json");
  const s = JSON.parse(readFileSync(p, "utf8")); s.next = 1024; writeFileSync(p, JSON.stringify(s));
  assert.throws(() => k.reserve(), /exhausted/);
});

test("a live (non-test) key cannot be reset by keygen --force, and unmanaged signing is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "lms-live-"));
  const live = LmsKeystore.generate(dir);
  assert.throws(() => LmsKeystore.generate(dir, { force: true }), /refusing to reset/);
  assert.throws(() => live.signUnmanaged(0, m1), /only allowed for test-only keys/);
});

test("every state change is appended to an fsynced log, and a rolled-back state.json is refused until restored", () => {
  const k = fresh();
  const q0 = k.reserve();
  k.sign(q0, m1);
  const backup = readFileSync(join(k.dir, "state.json"), "utf8");
  const q1 = k.reserve();
  k.sign(q1, m2);
  const log = readFileSync(join(k.dir, "state.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(log.map((e) => e.next), [1, 1, 2, 2]);
  writeFileSync(join(k.dir, "state.json"), backup);
  assert.throws(() => k.reserve(), /state rollback detected/);
  assert.throws(() => k.sign(q1, m1), /state rollback detected/);
  assert.deepEqual(k.restoreFromLog(), { next: 2, signed: 2 });
  assert.throws(() => k.sign(q1, m1), /already signed a different message/);
  assert.equal(k.reserve(), 2);
});

test("the mirror log in LMS_STATE_BACKUP_DIR also blocks a rollback when the local log is lost", () => {
  const mirror = mkdtempSync(join(tmpdir(), "lms-mirror-"));
  process.env.LMS_STATE_BACKUP_DIR = mirror;
  try {
    const k = fresh();
    const backup = readFileSync(join(k.dir, "state.json"), "utf8");
    k.reserve(); k.reserve();
    writeFileSync(join(k.dir, "state.json"), backup);
    writeFileSync(join(k.dir, "state.log"), "");
    assert.throws(() => k.reserve(), /state rollback detected/);
  } finally { delete process.env.LMS_STATE_BACKUP_DIR; }
});

test("live key files are owner-only, and a passphrase encrypts the LMS seed at rest", () => {
  const dir = mkdtempSync(join(tmpdir(), "lms-enc-"));
  const pass = "correct horse battery staple";
  const live = LmsKeystore.generate(dir, { passphrase: pass });
  const onDisk = readFileSync(join(dir, "key.json"), "utf8");
  assert.equal(JSON.parse(onDisk).version, 2);
  assert.equal(onDisk.includes("seedEnc"), true);
  assert.equal("seed" in JSON.parse(onDisk), false);
  assert.equal(live.encryptedAtRest, true);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "key.json")).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "tree.bin")).mode & 0o777, 0o600);
  assert.throws(() => LmsKeystore.open(dir), /encrypted keystore requires/);
  assert.throws(() => LmsKeystore.open(dir, { passphrase: "wrong passphrase!!" }), /wrong keystore passphrase/);
  const opened = LmsKeystore.open(dir, { passphrase: pass });
  const q = opened.reserve();
  const sig = opened.sign(q, m1);
  assert.equal(lmsVerify(opened.publicKey, m1, sig), true);
});

test("encrypted backup round-trips, rejects a wrong passphrase and never moves the counter backwards", async () => {
  const { createBackup, decryptBackup, restoreBackup } = await import("../src/backup.ts");
  const src = fresh();
  const q = src.reserve();
  src.sign(q, m1);
  const pass = "correct horse battery staple";
  const blob = createBackup(src.dir, pass);
  assert.equal(blob.includes(Buffer.from(testSeed("ks").toString("hex"))), false);
  assert.throws(() => decryptBackup(blob, "wrong passphrase!!"), /wrong passphrase/);
  const tampered = Buffer.from(blob); tampered[40] ^= 1;
  assert.throws(() => decryptBackup(tampered, pass), /wrong passphrase or corrupted/);
  assert.throws(() => createBackup(src.dir, "short"), /at least/);

  const dir = mkdtempSync(join(tmpdir(), "lms-restore-"));
  const r = restoreBackup(blob, pass, dir, 7);
  assert.deepEqual([r.backupNext, r.next], [1, 7]);
  const restored = LmsKeystore.open(dir);
  assert.equal(restored.status().next, 7);
  assert.throws(() => restored.sign(0, m2), /already signed a different message/);
  assert.equal(restored.reserve(), 7);
  assert.throws(() => restoreBackup(blob, pass, dir), /already exists/);
});
