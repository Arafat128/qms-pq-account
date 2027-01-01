import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SECURITY_HEADERS } from "./http.mjs";

const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));

describe("vercel.json", () => {
  it("applies the site security headers, including the existing CSP", () => {
    const rule = config.headers.find((entry) => entry.source === "/(.*)");
    assert.ok(rule, "missing catch-all header rule");
    const headers = Object.fromEntries(rule.headers.map((h) => [h.key, h.value]));
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
      assert.equal(headers[key], value, key);
    }
    assert.match(headers["Content-Security-Policy"], /font-src 'self'/);
    assert.match(headers["Content-Security-Policy"], /script-src 'self'/);
  });

  it("rewrites the public page routes to the app shell and leaves the stats API alone", () => {
    const sources = config.rewrites.map((rule) => rule.source);
    for (const route of ["/docs", "/faq", "/roadmap", "/how-it-works"]) {
      assert.ok(sources.includes(route), route);
      assert.equal(config.rewrites.find((rule) => rule.source === route).destination, "/index.html");
    }
    assert.equal(sources.some((source) => source.includes("api")), false);
  });
});
