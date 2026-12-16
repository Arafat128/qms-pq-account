import { describe, expect, it } from "vitest";
import { classifyPrefund } from "./funds";

describe("review funds verdict (by core error code)", () => {
  it("ok is no problem", () => expect(classifyPrefund({ ok: true })).toBeNull());
  it("INSUFFICIENT_FUNDS is insufficient", () => {
    expect(classifyPrefund({ ok: false, code: "INSUFFICIENT_FUNDS", message: "insufficient funds: the account's balance is 1 wei ..." })).toBe("insufficient");
  });
  it("PREFUND_UNAVAILABLE and any other failure is unavailable, whatever the message says", () => {
    expect(classifyPrefund({ ok: false, code: "PREFUND_UNAVAILABLE", message: "insufficient funds" })).toBe("unavailable");
    expect(classifyPrefund({ ok: false, code: "CHAIN", message: "insufficient funds: the account's balance is 1 wei" })).toBe("unavailable");
    expect(classifyPrefund({ ok: false, code: "CHAIN", message: "eth_getBalance: HTTP 503" })).toBe("unavailable");
  });
});
