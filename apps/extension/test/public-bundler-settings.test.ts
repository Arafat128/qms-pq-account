import { describe, expect, it } from "vitest";
import { boot, PASS } from "./harness";
import { DEFAULT_BUNDLER_URL } from "../src/shared/constants";

const T = 90_000;

describe("Public bundler default and settings migration", () => {
  it("defaults to the public Render bundler URL", async () => {
    expect(DEFAULT_BUNDLER_URL).toBe("https://qms-pq-bundler.onrender.com");
    const h = await boot();
    const s = await h.ok<any>({ type: "getSettings" });
    expect(s.bundlerUrl).toBe("https://qms-pq-bundler.onrender.com");
  }, T);

  it("migrates legacy stored 127.0.0.1:4337 to the public bundler URL on load", async () => {
    const h = await boot();
    h.local.m.set("ext:settings", {
      autoLockMinutes: 5,
      rpcUrl: "https://rpc.testnet.qms.finance",
      bundlerUrl: "http://127.0.0.1:4337",
      watchAfterRestart: true,
      rpcFallbackUrls: [],
      bundlerUrls: [],
    });
    const h2 = await boot({ restart: { net: h.net, local: h.local } });
    const s = await h2.ok<any>({ type: "getSettings" });
    expect(s.bundlerUrl).toBe("https://qms-pq-bundler.onrender.com");
  }, T);

  it("preserves http://127.0.0.1:4337 across restarts when explicitly saved in Settings, and preserves other custom URLs", async () => {
    const h = await boot();
    await h.setup();
    const updated = await h.ok<any>({ type: "updateSettings", bundlerUrl: "http://127.0.0.1:4337" });
    expect(updated.bundlerUrl).toBe("http://127.0.0.1:4337");
    expect(updated.bundlerUrlCustom).toBeUndefined();

    const h2 = await boot({ restart: { net: h.net, local: h.local } });
    const s2 = await h2.ok<any>({ type: "getSettings" });
    expect(s2.bundlerUrl).toBe("http://127.0.0.1:4337");
    expect(s2.bundlerUrlCustom).toBeUndefined();

    await h2.ok({ type: "unlock", password: PASS });
    await h2.ok({ type: "updateSettings", bundlerUrl: "https://custom-bundler.example" });
    const h3 = await boot({ restart: { net: h2.net, local: h2.local } });
    const s3 = await h3.ok<any>({ type: "getSettings" });
    expect(s3.bundlerUrl).toBe("https://custom-bundler.example");
  }, T);
});
