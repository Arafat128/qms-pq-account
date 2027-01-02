import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "./api";

describe("ui api sendMessage failures", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("asks the user to reload the page when the extension context was invalidated", async () => {
    vi.stubGlobal("chrome", { runtime: { sendMessage: async () => { throw new Error("Extension context invalidated."); } } });
    const err = await api({ type: "getState" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe("RELOADED");
    expect(err.message).toMatch(/reloaded or updated/i);
    expect(err.message).toMatch(/reload this page/i);
  });

  it("says the background service stopped for other sendMessage rejections", async () => {
    vi.stubGlobal("chrome", { runtime: { sendMessage: async () => { throw new Error("Could not establish connection. Receiving end does not exist."); } } });
    const err = await api({ type: "getState" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe("UNAVAILABLE");
    expect(err.message).toMatch(/background service stopped/i);
  });
});
