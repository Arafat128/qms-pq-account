import { describe, expect, it } from "vitest";
import { isLookalike } from "./validate";
import { parseRequest } from "./messages";

const KNOWN = "0x52908400098527886e0f7030069857d2e4169ee7";
describe("lookalike recipients", () => {
  it("same first and last 4 hex, different middle", () => {
    expect(isLookalike("0x5290" + "0".repeat(32) + "9ee7", [KNOWN])).toBe(true);
    expect(isLookalike(KNOWN.toUpperCase().replace("0X", "0x"), [KNOWN])).toBe(false);
    expect(isLookalike("0x5290" + "0".repeat(32) + "9ee8", [KNOWN])).toBe(false);
    expect(isLookalike("0x5291" + "0".repeat(32) + "9ee7", [KNOWN])).toBe(false);
    expect(isLookalike("nope", [KNOWN])).toBe(false);
    expect(isLookalike("0x5290" + "0".repeat(32) + "9ee7", [])).toBe(false);
  });
});

describe("R5 request schema", () => {
  it("watchAfterRestart must be a boolean", () => {
    expect(parseRequest({ type: "updateSettings", watchAfterRestart: false })).not.toBeNull();
    expect(parseRequest({ type: "updateSettings", watchAfterRestart: "no" })).toBeNull();
    expect(parseRequest({ type: "updateSettings", watchAfterRestart: 0 })).toBeNull();
  });
  it("releasePendingSends needs confirm: true and nothing else", () => {
    expect(parseRequest({ type: "releasePendingSends", confirm: true })).not.toBeNull();
    for (const bad of [{}, { confirm: false }, { confirm: "true" }, { confirm: 1 }, { confirm: true, all: true }]) expect(parseRequest({ type: "releasePendingSends", ...bad })).toBeNull();
  });
});
