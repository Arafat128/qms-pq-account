import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import "../loopback.mjs";

function bound(server) {
  return new Promise((resolve) => server.listen({ port: 0, host: "0.0.0.0" }, () => resolve(server.address().address)));
}

function listenWith(args) {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(...args, () => {
      const addr = s.address().address;
      s.close(() => resolve(addr));
    });
  });
}

test("loopback preload rewrites Alto's 0.0.0.0 bind to 127.0.0.1", async () => {
  const s = net.createServer();
  const addr = await bound(s);
  s.close();
  assert.equal(addr, "127.0.0.1");
});

test("loopback preload rewrites a port-only bind to 127.0.0.1", async () => {
  const s = net.createServer();
  const addr = await new Promise((resolve) => s.listen(0, () => resolve(s.address().address)));
  s.close();
  assert.equal(addr, "127.0.0.1");
});

for (const [name, args] of [
  ["{ port, host: '' }", [{ port: 0, host: "" }]],
  ["{ port, host: null }", [{ port: 0, host: null }]],
  ["{ port } (no host)", [{ port: 0 }]],
  ["listen(port, '')", [0, ""]],
  ["listen(port, null)", [0, null]],
  ["listen(port, backlog)", [0, 511]],
  ["listen(port, '::')", [0, "::"]],
]) {
  test(`loopback preload rewrites ${name} to 127.0.0.1`, async () => {
    assert.equal(await listenWith(args), "127.0.0.1");
  });
}

test("loopback preload leaves an explicit loopback host unchanged", async () => {
  assert.equal(await listenWith([0, "127.0.0.1"]), "127.0.0.1");
});
