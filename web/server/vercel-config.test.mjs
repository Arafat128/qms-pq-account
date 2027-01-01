import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SECURITY_HEADERS } from "./http.mjs";

const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
const rootConfig = JSON.parse(readFileSync(new URL("../../vercel.json", import.meta.url), "utf8"));

function assertSiteConfig(candidate, label) {
  const rule = candidate.headers.find((entry) => entry.source === "/(.*)");
  assert.ok(rule, label + " missing catch-all header rule");
  const headers = Object.fromEntries(rule.headers.map((h) => [h.key, h.value]));
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(headers[key], value, label + " " + key);
  }
  assert.match(headers["Content-Security-Policy"], /font-src 'self'/);
  assert.match(headers["Content-Security-Policy"], /script-src 'self'/);

  const sources = candidate.rewrites.map((rule) => rule.source);
  for (const route of ["/docs", "/faq", "/roadmap", "/how-it-works"]) {
    assert.ok(sources.includes(route), label + " " + route);
    assert.equal(candidate.rewrites.find((rule) => rule.source === route).destination, "/index.html");
  }
  assert.equal(sources.some((source) => source.includes("api")), false, label);
}

describe("vercel.json", () => {
  it("applies the site security headers, including the existing CSP", () => {
    assertSiteConfig(config, "web/vercel.json");
  });

  it("rewrites the public page routes to the app shell and leaves the stats API alone", () => {
    const sources = config.rewrites.map((rule) => rule.source);
    for (const route of ["/docs", "/faq", "/roadmap", "/how-it-works"]) {
      assert.ok(sources.includes(route), route);
      assert.equal(config.rewrites.find((rule) => rule.source === route).destination, "/index.html");
    }
    assert.equal(sources.some((source) => source.includes("api")), false);
  });

  it("keeps a repository-root config for a Vercel project whose root is not web", () => {
    assertSiteConfig(rootConfig, "vercel.json");
    assert.equal(rootConfig.outputDirectory, "web/dist");
    assert.match(rootConfig.buildCommand, /web/);
    assert.match(rootConfig.installCommand, /web/);
  });
});
