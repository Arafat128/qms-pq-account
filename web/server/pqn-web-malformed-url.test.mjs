import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import http from "node:http";
import { fileURLToPath } from "node:url";

// Starts the real site entry point in a child process. All fetch calls are mocked,
// so this test never contacts the network beyond loopback.
test("new web server survives a malformed percent-encoded request URL", async () => {
  const port = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    globalThis.fetch = async () => { throw new Error("offline test"); };
    const { createSiteServer } = await import(process.argv[1]);
    createSiteServer().listen(Number(process.argv[2]), "127.0.0.1", () => console.log("ready"));
  `, "file://" + root + "/web/server/index.mjs", String(port)], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", d => output += d);
  child.stderr.on("data", d => output += d);
  try {
    for (let i = 0; i < 100 && !output.includes("ready"); i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(output.includes("ready"), output);
    const get = (path) => new Promise((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, path, agent: false }, res => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
      req.on("error", () => resolve(0));
      req.setTimeout(2000, () => { req.destroy(); resolve(0); });
      req.end();
    });
    const bad = await get("/%E0%A4%A");
    await new Promise(r => setTimeout(r, 200));
    const after = await get("/");
    console.log({ bad, after, exitCode: child.exitCode });
    assert.equal(child.exitCode, null, "site process exited: " + output);
    assert.equal(bad, 400);
    assert.notEqual(after, 0);
  } finally {
    child.kill();
  }
});
