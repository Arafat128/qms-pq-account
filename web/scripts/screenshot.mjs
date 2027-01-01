// Headless end-to-end check: loads the local demo, optionally sends a no-op from the UI, and saves screenshots.
// Build the site with VITE_ENABLE_DEMO=1 first. Uses an installed Chrome or Edge (no browser download).
// Usage: node scripts/screenshot.mjs [--send]
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";

const URL = process.env.DEMO_URL ?? "http://127.0.0.1:8790";
const channel = process.env.BROWSER_CHANNEL ?? (process.platform === "win32" ? "msedge" : "chrome");
const out = new globalThis.URL("../../docs/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ channel, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 980 }, deviceScaleFactor: 1 });
await page.goto(URL, { waitUntil: "networkidle" });
await page.getByText("Bundler online").waitFor({ timeout: 30000 });
await page.getByTestId("benchmark").waitFor({ timeout: 15000 });
await page.screenshot({ path: `${out}demo-overview.png`, fullPage: true });
if (process.argv.includes("--send")) {
  await page.getByRole("button", { name: "No-op call" }).click();
  await page.getByRole("button", { name: "Sign with LMS and send" }).click();
  const r = page.getByTestId("result");
  await r.waitFor({ timeout: 240000 });
  console.log("UI result:", (await r.innerText()).trim());
  await page.screenshot({ path: `${out}demo-after-send.png`, fullPage: true });
}
await browser.close();
