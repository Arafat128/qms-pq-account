// The replacement button needs an explicit confirmation. A default retry reuses the stored rotation and signs no fresh leaf.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { boot } from "./harness";
import { BundlerRejection } from "../../../packages/wallet-core/src/errors.ts";

const T = 120_000;
const ROOT = new URL("..", import.meta.url).pathname;

async function openRotation(phase: "not-proposed" | "foreign-pending") {
  const dir = mkdtempSync(join(tmpdir(), "rotation-ui-"));
  const entry = join(dir, "entry.tsx");
  writeFileSync(entry, `
    import { createRoot } from "react-dom/client";
    import { Rotation } from ${JSON.stringify(join(ROOT, "src/ui/popup/screens/Rotation.tsx"))};
    const state = { hasVault: true, locked: false, backupDone: true, backupStale: false, backupAt: 1, activeAccountId: "a", autoLockMinutes: 5, unlockRetryAt: 0, kdfProgress: null, restoredDevice: false, recovery: null, hasRecoveryPhrase: true };
    createRoot(document.getElementById("root")).render(<Rotation nav={() => undefined} state={state} onDone={() => undefined} />);
  `);
  const bundle = join(dir, "ui.js");
  await build({ entryPoints: [entry], bundle: true, outfile: bundle, format: "iife", jsx: "automatic", logLevel: "silent", absWorkingDir: ROOT, nodePaths: [join(ROOT, "node_modules")] });
  writeFileSync(join(dir, "index.html"), `<!doctype html><div id="root"></div><script>
    window.__calls = [];
    window.chrome = { runtime: { sendMessage: async (req) => {
      window.__calls.push(req);
      if (req.type === "getRotation") return { ok: true, data: {
        leaf: { used: 1, total: 1024, warn: false, urgent: false, remaining: 1000, mustRotate: false },
        status: { deployed: true, dailyLimitWei: "1", remainingTodayWei: "1", keyHeld: true, rotation: { phase: ${JSON.stringify(phase)}, executeAfter: null, chainTime: 1 } },
        pendingKeyPrepared: true, backupStale: false, urgency: "none", leafStateDamaged: false, gasCaps: null, proposeBlocked: false
      } };
      if ((req.type === "executeRotation" || req.type === "cancelRotation") && req.allowNewLeaf !== true) {
        return { ok: false, code: "WALLET_UPDATE_REQUIRED", error: "Update PQ Wallet to v1.2.1. This key-rotation step was rejected, and no new one-time key was used." };
      }
      if (req.type === "executeRotation" || req.type === "cancelRotation") return { ok: true, data: { phase: "proposed", txHash: null, executeAfter: null, pending: false, resent: false, message: null } };
      return { ok: true, data: null };
    } } };
  </script><script src="./ui.js"></script>`);
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox", "--headless=new"] });
  const page = await browser.newPage();
  await page.goto("file://" + join(dir, "index.html"));
  return { browser, page };
}

describe("rotation replacement confirmation", () => {
  it("shows the replacement button only after the update error, and a normal confirm does not replace", async () => {
    const { browser, page } = await openRotation("not-proposed");
    try {
      await page.getByTestId("rotate").click();
      expect(await page.getByTestId("rotation-update-replace").count()).toBe(0);
      await page.getByTestId("rotate-confirm").click();
      await page.getByTestId("rotation-update-replace").waitFor();
      const before = await page.evaluate(() => (window as any).__calls.filter((c: any) => c.type === "executeRotation"));
      expect(before).toEqual([{ type: "executeRotation" }]);
      await page.getByTestId("rotate-confirm").click();
      await page.getByTestId("rotation-update-replace").waitFor();
      const retries = await page.evaluate(() => (window as any).__calls.filter((c: any) => c.type === "executeRotation"));
      expect(retries.every((c: any) => c.allowNewLeaf !== true)).toBe(true);
      await page.getByTestId("rotation-update-replace").click();
      await page.waitForFunction(() => (window as any).__calls.some((c: any) => c.type === "executeRotation" && c.allowNewLeaf === true));
    } finally {
      await browser.close();
    }
  }, T);

  it("a default retry reuses the stored proposal and signs no fresh leaf", async () => {
    const h: any = await boot();
    await h.setup();
    const gate = await h.call({ type: "executeRotation" });
    if (!gate.ok && gate.code === "BACKUP_REQUIRED") {
      await h.ok({ type: "exportBackup" });
      await h.ok({ type: "confirmBackup" });
    }
    const real = h.net.send.bind(h.net);
    const leaves: number[] = [];
    h.net.send = async (op: any) => {
      const data = String(op.callData).toLowerCase();
      if (data.startsWith("0x15aaf972")) {
        leaves.push(Number((op.nonce >> 64n) & 0xffffffffn));
        throw new BundlerRejection("Update to PQ Wallet v1.2.1 before sending this rotation.", -32602);
      }
      return real(op);
    };
    expect((await h.call({ type: "executeRotation" })).code).toBe("WALLET_UPDATE_REQUIRED");
    expect((await h.call({ type: "executeRotation" })).code).toBe("WALLET_UPDATE_REQUIRED");
    expect(leaves).toHaveLength(2);
    expect(leaves[0]).toBe(leaves[1]);
    expect((await h.call({ type: "executeRotation", allowNewLeaf: "yes" })).code).toBe("BAD_REQUEST");
    expect(leaves).toHaveLength(2);
  }, T);
});
