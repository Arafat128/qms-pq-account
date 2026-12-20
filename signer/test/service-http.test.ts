import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createSignerApp, type DemoWallet } from "../service/app.ts";
import { SessionSpend, SlidingWindowLimiter } from "../service/guard.ts";

const TOKEN = "c".repeat(64);
const TO = "0x" + "22".repeat(20);
const origin = "http://127.0.0.1:8790";

describe("signer service over HTTP (stub wallet, no keystore)", () => {
  let dir: string;
  const servers: ReturnType<typeof createSignerApp>[] = [];
  let sends = 0;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "pq-app-"));
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "index.html"), "<html><head><title>demo</title></head><body></body></html>");
  });
  after(() => { for (const s of servers) s.close(); rmSync(dir, { recursive: true, force: true }); });

  async function start(limiter?: SlidingWindowLimiter) {
    const wallet: DemoWallet = {
      cfg: { chainId: 19480 },
      status: async () => ({ ok: true }),
      history: () => [],
      send: async () => { sends++; return { success: true }; },
    };
    const server = createSignerApp({ wallet, staticDir: join(dir, "dist"), port: 8790, token: TOKEN, limiter });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  }
  async function send(base: string, body: unknown, token: string | null = TOKEN) {
    const headers: Record<string, string> = { "content-type": "application/json", origin };
    if (token !== null) headers["x-signer-token"] = token;
    const r = await fetch(base + "/api/send", { method: "POST", headers, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as { error?: string } };
  }
  const transfer = (amountQms: string) => ({ confirm: true, chainId: 19480, kind: "transfer", to: TO, amountQms });
  const noop = { confirm: true, chainId: 19480, kind: "noop" };

  it("injects the session token into the served index.html", async () => {
    const base = await start();
    const html = await (await fetch(base + "/")).text();
    assert.ok(html.includes('<meta name="signer-token" content="' + TOKEN + '" />'));
  });
  it("serves the session token to the same-origin dev UI and refuses cross-site requests", async () => {
    const base = await start();
    const ok = await fetch(base + "/api/session");
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { token: string }).token, TOKEN);
    const bad = await fetch(base + "/api/session", { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(bad.status, 403);
  });
  it("rejects a missing token with 401", async () => {
    assert.equal((await send(await start(), transfer("0.001"), null)).status, 401);
  });
  it("rejects a wrong token with 401", async () => {
    assert.equal((await send(await start(), transfer("0.001"), "d".repeat(64))).status, 401);
  });
  it("rejects a foreign origin with 403", async () => {
    const base = await start();
    const r = await fetch(base + "/api/send", { method: "POST", headers: { "content-type": "application/json", origin: "http://evil.example", "x-signer-token": TOKEN }, body: JSON.stringify(transfer("0.001")) });
    assert.equal(r.status, 403);
  });
  it("rejects an unconfirmed request with 400", async () => {
    assert.equal((await send(await start(), { chainId: 19480, kind: "transfer", to: TO, amountQms: "0.001" })).status, 400);
  });
  it("accepts a valid confirmed request", async () => {
    const before = sends;
    assert.equal((await send(await start(), transfer("0.01"))).status, 200);
    assert.equal(sends, before + 1);
  });
  it("enforces the 0.05 QMS cumulative session spend cap with 403", async () => {
    const base = await start(new SlidingWindowLimiter(1000, 60_000));
    for (let i = 0; i < 5; i++) assert.equal((await send(base, transfer("0.01"))).status, 200);
    const before = sends;
    const r = await send(base, transfer("0.001"));
    assert.equal(r.status, 403);
    assert.match(r.body.error ?? "", /cumulative spend cap/);
    assert.equal(sends, before);
    assert.equal((await send(base, noop)).status, 200, "no-value no-ops still pass once the transfer cap is reached");
  });
  it("enforces the rate limit with 429 (max 5 send requests per 60 s)", async () => {
    const base = await start();
    for (let i = 0; i < 5; i++) assert.equal((await send(base, noop)).status, 200);
    const r = await send(base, noop);
    assert.equal(r.status, 429);
  });
  it("blocks static traversal over HTTP", async () => {
    const base = await start();
    const r = await fetch(base + "/..%2f..%2fpackage.json");
    assert.equal(r.status, 403);
  });
  it("refuses to build the app for a non-testnet chain", () => {
    const wallet: DemoWallet = { cfg: { chainId: 1 }, status: async () => ({}), history: () => [], send: async () => ({}) };
    assert.throws(() => createSignerApp({ wallet }), /testnet-only/);
  });
});

describe("session spend cap vs. submitted-but-unconfirmed sends", () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "pq-unc-"));
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "index.html"), "<html><head></head></html>");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  async function start(sendImpl: () => Promise<unknown>) {
    const spend = new SessionSpend();
    const calls: unknown[] = [];
    const wallet: DemoWallet = {
      cfg: { chainId: 19480 },
      status: async () => ({}),
      history: () => [],
      send: async (r) => { calls.push(r); return sendImpl(); },
    };
    const server = createSignerApp({ wallet, staticDir: join(dir, "dist"), port: 8790, token: TOKEN, spend, limiter: new SlidingWindowLimiter(1000, 60_000) });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const send = async (amountQms: string) => {
      const r = await fetch(base + "/api/send", {
        method: "POST",
        headers: { origin, "content-type": "application/json", "x-signer-token": TOKEN },
        body: JSON.stringify({ confirm: true, chainId: 19480, kind: "transfer", to: TO, amountQms }),
      });
      return r.status;
    };
    return { server, spend, calls, send };
  }
  const CAP = 50_000_000_000_000_000n;

  it("'no receipt yet' (submitted, may still be included) keeps the reservation", async () => {
    let mode = "noreceipt";
    const s = await start(async () => { if (mode === "noreceipt") throw new Error("no receipt yet for 0xabc; it may still be pending"); return { success: true }; });
    try {
      for (let i = 0; i < 5; i++) assert.equal(await s.send("0.01"), 400);
      assert.equal(s.spend.spentWei, CAP, "5 submitted 0.01 transfers must still count against the 0.05 cap");
      mode = "ok";
      const before = s.calls.length;
      assert.equal(await s.send("0.01"), 403, "cap must refuse a further transfer");
      assert.equal(s.calls.length, before, "wallet.send must not be called past the cap");
    } finally { s.server.close(); }
  });

  it("'bundler returned an unexpected userOpHash' keeps the reservation", async () => {
    const s = await start(async () => { throw new Error("bundler returned an unexpected userOpHash"); });
    try {
      assert.equal(await s.send("0.01"), 400);
      assert.equal(s.spend.spentWei, 10_000_000_000_000_000n);
    } finally { s.server.close(); }
  });

  it("a failure before submission (bundler offline) still releases the reservation", async () => {
    let mode = "offline";
    const s = await start(async () => { if (mode === "offline") throw new Error("fetch failed"); return { success: true }; });
    try {
      for (let i = 0; i < 5; i++) assert.equal(await s.send("0.01"), 400);
      assert.equal(s.spend.spentWei, 0n);
      mode = "ok";
      for (let i = 0; i < 5; i++) assert.equal(await s.send("0.01"), 200);
      assert.equal(await s.send("0.001"), 403);
    } finally { s.server.close(); }
  });
});
