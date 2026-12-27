import { createServer } from "node:http";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { originAllowed, parseAllowlist, corsGate, SECURITY_HEADERS } from "./http.mjs";

describe("CORS allowlist", () => {
  const allowlist = parseAllowlist("https://wallet.example");

  it("allows same-origin requests with no Origin header", () => {
    assert.equal(originAllowed(undefined, "127.0.0.1:4173", allowlist), true);
  });

  it("allows listed origins and localhost", () => {
    assert.equal(originAllowed("https://wallet.example", "wallet.example", allowlist), true);
    assert.equal(originAllowed("http://localhost:5173", "localhost:5173", allowlist), true);
  });

  it("rejects foreign origins", () => {
    assert.equal(originAllowed("https://evil.example", "127.0.0.1:4173", allowlist), false);
  });
});

describe("security headers", () => {
  it("sets a restrictive content security policy", () => {
    assert.match(SECURITY_HEADERS["Content-Security-Policy"], /default-src 'self'/);
    assert.equal(SECURITY_HEADERS["X-Content-Type-Options"], "nosniff");
    assert.equal(SECURITY_HEADERS["X-Frame-Options"], "DENY");
  });
});

describe("corsGate", () => {
  it("returns 403 for a disallowed Origin", async () => {
    const allowlist = parseAllowlist("");
    const server = createServer((req, res) => {
      corsGate(req, res, allowlist);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/stats`, { headers: { Origin: "https://evil.example" } });
    assert.equal(res.status, 403);
    server.close();
  });
});
