import { describe, expect, it } from "vitest";
import { classifyPrefund } from "./funds";

describe("review funds verdict", () => {
  it("ok is no problem", () => expect(classifyPrefund({ ok: true })).toBeNull());
  it("the core's insufficient-funds refusal is insufficient", () => {
    expect(classifyPrefund({ ok: false, code: "CHAIN", message: "insufficient funds: the account's balance is 1 wei ..." })).toBe("insufficient");
  });
  it("a network or reader failure is unavailable, never insufficient", () => {
    expect(classifyPrefund({ ok: false, code: "CHAIN", message: "eth_getBalance: HTTP 503" })).toBe("unavailable");
    expect(classifyPrefund({ ok: false, code: "CHAIN", message: "the chain reader returned invalid account funds; nothing was signed" })).toBe("unavailable");
    expect(classifyPrefund({ ok: false, code: "PREFUND_UNAVAILABLE", message: "insufficient funds" })).toBe("unavailable");
  });
});
