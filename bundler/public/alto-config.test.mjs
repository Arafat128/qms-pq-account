import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

for (const file of ["../alto.config.json", "./alto.config.json"]) {
  test(`${file} uses Alto API v2 and does not log full RPC bodies`, () => {
    const config = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
    assert.equal(config["api-version"], "v2");
    assert.equal(config["default-api-version"], "v2");
    assert.equal(config["rpc-log-level"], "warn");
  });
}
