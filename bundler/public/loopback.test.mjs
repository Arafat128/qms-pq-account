import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import "../loopback.mjs";

function bound(server) {
  return new Promise((resolve) => server.listen({ port: 0, host: "0.0.0.0" }, () => resolve(server.address().address)));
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
