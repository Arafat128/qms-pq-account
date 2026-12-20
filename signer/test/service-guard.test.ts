import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEther } from "viem";
import {
  SessionSpend, SlidingWindowLimiter, checkConfirmation, resolveStaticFile, tokenMatches,
} from "../service/guard.ts";

describe("session token", () => {
  const token = "a".repeat(64);
  it("rejects a missing token", () => {
    assert.equal(tokenMatches(undefined, token), false);
    assert.equal(tokenMatches("", token), false);
  });
  it("rejects a wrong token of the same or different length", () => {
    assert.equal(tokenMatches("b".repeat(64), token), false);
    assert.equal(tokenMatches("a".repeat(63), token), false);
    assert.equal(tokenMatches(["a".repeat(64)], token), false);
  });
  it("accepts the exact token", () => {
    assert.equal(tokenMatches(token, token), true);
  });
});

describe("rate limit", () => {
  it("allows 5 requests per 60 s and blocks the 6th until the window slides", () => {
    const l = new SlidingWindowLimiter(5, 60_000);
    for (let i = 0; i < 5; i++) assert.equal(l.allow(1_000 + i), true);
    assert.equal(l.allow(2_000), false);
    assert.ok(l.retryAfterSeconds(2_000) > 0);
    assert.equal(l.allow(1_000 + 60_000), true);
  });
});

describe("cumulative session spend cap", () => {
  it("caps total transfers at 0.05 QMS across requests", () => {
    const s = new SessionSpend(parseEther("0.05"));
    for (let i = 0; i < 5; i++) assert.equal(s.reserve(parseEther("0.01")), true);
    assert.equal(s.reserve(parseEther("0.000001")), false);
    assert.equal(s.spentWei, parseEther("0.05"));
  });
  it("releases a reservation when the send fails", () => {
    const s = new SessionSpend(parseEther("0.05"));
    assert.equal(s.reserve(parseEther("0.05")), true);
    s.release(parseEther("0.05"));
    assert.equal(s.reserve(parseEther("0.05")), true);
  });
});

describe("explicit confirmation", () => {
  const to = "0x" + "11".repeat(20);
  it("rejects requests without confirm: true", () => {
    const r = checkConfirmation({ chainId: 19480, kind: "transfer", to, amountQms: "0.001" }, 19480);
    assert.equal(r.ok, false);
  });
  it("rejects a missing or wrong chainId", () => {
    assert.equal(checkConfirmation({ confirm: true, kind: "noop" }, 19480).ok, false);
    assert.equal(checkConfirmation({ confirm: true, chainId: 1, kind: "noop" }, 19480).ok, false);
    assert.equal(checkConfirmation({ confirm: true, chainId: "19480", kind: "noop" }, 19480).ok, false);
  });
  it("rejects transfers without recipient or amountQms (legacy 'amount' field is not accepted)", () => {
    assert.equal(checkConfirmation({ confirm: true, chainId: 19480, kind: "transfer", amountQms: "0.001" }, 19480).ok, false);
    assert.equal(checkConfirmation({ confirm: true, chainId: 19480, kind: "transfer", to, amount: "0.001" }, 19480).ok, false);
  });
  it("accepts a confirmed transfer and a confirmed no-op", () => {
    const t = checkConfirmation({ confirm: true, chainId: 19480, kind: "transfer", to, amountQms: "0.001" }, 19480);
    assert.equal(t.ok, true);
    if (t.ok) { assert.equal(t.valueWei, parseEther("0.001")); assert.equal(t.req.kind, "transfer"); }
    const n = checkConfirmation({ confirm: true, chainId: 19480, kind: "noop" }, 19480);
    assert.equal(n.ok, true);
    if (n.ok) assert.equal(n.valueWei, 0n);
  });
});

describe("static file containment", () => {
  let base: string, dist: string, evil: string, linkCreated = false, linkIsDir = false;
  before(() => {
    base = mkdtempSync(join(tmpdir(), "pq-static-"));
    dist = join(base, "dist");
    evil = join(base, "dist-evil");
    mkdirSync(join(dist, "assets"), { recursive: true });
    mkdirSync(evil);
    writeFileSync(join(dist, "index.html"), "<html><head></head></html>");
    writeFileSync(join(dist, "assets", "app.js"), "console.log(1)");
    writeFileSync(join(evil, "secret.txt"), "sibling secret");
    writeFileSync(join(base, "outside.txt"), "outside secret");
    try {
      symlinkSync(join(base, "outside.txt"), join(dist, "leak.txt"), "file");
      linkCreated = true;
    } catch {
      try { symlinkSync(base, join(dist, "leakdir"), "junction"); linkCreated = true; linkIsDir = true; } catch {
        try { execFileSync("cmd", ["/c", "mklink", "/J", join(dist, "leakdir"), base], { stdio: "ignore" }); linkCreated = true; linkIsDir = true; } catch { linkCreated = false; linkIsDir = false; }
      }
    }
  });
  after(() => rmSync(base, { recursive: true, force: true }));

  it("serves real files inside dist and the index for /", () => {
    const a = resolveStaticFile(dist, "/assets/app.js");
    assert.equal(a.status, 200);
    const i = resolveStaticFile(dist, "/");
    assert.equal(i.status, 200);
    if (i.status === 200) assert.ok(i.file.endsWith("index.html"));
  });
  it("falls back to index.html for unknown in-dist routes", () => {
    const r = resolveStaticFile(dist, "/some/route");
    assert.equal(r.status, 200);
    if (r.status === 200) assert.ok(r.file.endsWith("index.html"));
  });
  it("rejects .. traversal", () => {
    for (const u of ["/../outside.txt", "/assets/../../outside.txt", "/%2e%2e/outside.txt", "/..%2foutside.txt", "/%2e%2e%2fdist-evil%2fsecret.txt"]) {
      const r = resolveStaticFile(dist, u);
      assert.equal(r.status, 403, u);
    }
  });
  it("rejects the sibling-prefix directory bypass (dist-evil)", () => {
    const r = resolveStaticFile(dist, "/../dist-evil/secret.txt");
    assert.equal(r.status, 403);
  });
  it("rejects null bytes and malformed encodings", () => {
    assert.equal(resolveStaticFile(dist, "/index.html%00.js").status, 400);
    assert.equal(resolveStaticFile(dist, "/%E0%A4%A").status, 400);
  });
  it("rejects a symlink or junction inside dist that points outside dist", (t) => {
    if (!linkCreated) { t.skip("cannot create symlinks or junctions on this host"); return; }
    const r = resolveStaticFile(dist, linkIsDir ? "/leakdir/outside.txt" : "/leak.txt");
    assert.equal(r.status, 403);
  });
});
