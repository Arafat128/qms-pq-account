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

const hex = (s: string) => "0x" + s;
describe("R5 follow-up lookalike: longer ends and small edit distance", () => {
  const known = hex("52908400098527886e0f7030069857d2e4169ee7");
  it("first 6 and last 6 match (middle differs)", () => {
    expect(isLookalike(hex("529084" + "f".repeat(28) + "169ee7"), [known])).toBe(true);
  });
  it("first 8 only, or last 8 only", () => {
    expect(isLookalike(hex("52908400" + "f".repeat(32)), [known])).toBe(true);
    expect(isLookalike(hex("f".repeat(32) + "e4169ee7"), [known])).toBe(true);
    // 7 at one end alone is not enough.
    expect(isLookalike(hex("5290840" + "f".repeat(33)), [known])).toBe(false);
    expect(isLookalike(hex("f".repeat(33) + "4169ee7"), [known])).toBe(false);
  });
  it("ends that add up to 10 characters (5 + 5)", () => {
    expect(isLookalike(hex("52908" + "f".repeat(30) + "69ee7"), [known])).toBe(true);
  });
  it("small edit distance: up to 4 changes in the middle, or swapped neighbours", () => {
    const b = known.slice(2).split("");
    b[20] = b[20] === "a" ? "b" : "a"; b[25] = b[25] === "a" ? "b" : "a";
    expect(isLookalike(hex(b.join("")), [known])).toBe(true);
    const sw = known.slice(2).split("");
    const t = sw[18] ?? ""; sw[18] = sw[19] ?? ""; sw[19] = t;
    if (sw.join("") !== known.slice(2)) expect(isLookalike(hex(sw.join("")), [known])).toBe(true);
  });
  it("an unrelated address isn't flagged, and neither is the same address in another case", () => {
    expect(isLookalike(hex("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f80123"), [known])).toBe(false);
    expect(isLookalike(known.toUpperCase().replace("0X", "0x"), [known])).toBe(false);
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
