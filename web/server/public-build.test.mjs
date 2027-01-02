import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const src = fileURLToPath(new URL("../src", import.meta.url));

function builtJs() {
  const assets = join(dist, "assets");
  return readdirSync(assets).filter((name) => name.endsWith(".js")).map((name) => readFileSync(join(assets, name), "utf8")).join("\n");
}

describe("public website source and build", () => {
  it("loads the local demo only when the demo build flag is set", () => {
    const main = readFileSync(join(src, "main.tsx"), "utf8");
    assert.match(main, /VITE_ENABLE_DEMO === "1"/);
    assert.match(main, /import\("\.\/demo\/DemoApp"\)/);
  });

  it("states that the software is unaudited and keeps the v1.3.2 download links", () => {
    const app = readFileSync(join(src, "App.tsx"), "utf8");
    const content = readFileSync(join(src, "content.ts"), "utf8");
    assert.match(app, /Testnet software, not externally audited/);
    assert.match(content, /releases\/tag\/v1\.3\.2/);
    assert.match(content, /pq-wallet-extension-v1\.3\.2\.zip/);
    assert.match(app, /Download Extension v1\.3\.2/);
    assert.match(app, /Update to v1\.2\.1 before rotating keys/);
    assert.equal(content.includes("v1.2.1/pq-wallet-extension"), false);
    assert.equal(app.includes("pq-wallet-extension-v1.2.1.zip"), false);
    assert.equal(app.includes("135,834"), false);
    assert.equal(content.includes("135,834"), false);
    assert.equal(app.includes("SHA-256(UserOperation)"), false);
  });

  it("does not ship the local demo signer page in the public build", () => {
    if (!existsSync(join(dist, "assets"))) return;
    const text = builtJs();
    assert.equal(text.includes("Can't reach the signer service"), false);
    assert.equal(text.includes("Sign with LMS and send"), false);
    assert.match(text, /Testnet software, not externally audited/);
  });
});
