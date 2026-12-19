// BH-9 W2 regression test: WalletConnect auto-navigation must not mistake a pre-existing session for the newly approved one.
// Renders ConnectedSites in headless Chrome (playwright-core) from a small Vite bundle of the component under test.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright-core";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const extRoot = fileURLToPath(new URL("..", import.meta.url));
const URI = "wc:7b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff001@2?relay-protocol=irn&symKey=" + "ab".repeat(32);
let dir = "";
let bundle = "";
let browser: Browser;

beforeAll(async () => {
  dir = mkdtempSync(join(extRoot, "node_modules", ".pq-wc-probe-"));
  const entry = join(dir, "entry.tsx");
  writeFileSync(entry, [
    'import { createRoot } from "react-dom/client";',
    'import { act, createElement } from "react";',
    'import { ConnectedSites } from ' + JSON.stringify(pathToFileURL(join(extRoot, "src/ui/popup/screens/ConnectedSites.tsx")).href) + ';',
    "(window as any).__c = { createRoot, act, createElement, ConnectedSites };",
  ].join("\n"));
  await build({
    root: dir, configFile: false, logLevel: "silent", plugins: [react()], define: { "process.env.NODE_ENV": '"development"' },
    build: { outDir: join(dir, "out"), emptyOutDir: true, lib: { entry, formats: ["iife"], name: "P", fileName: () => "probe.js" } },
  });
  bundle = readFileSync(join(dir, "out", "probe.js"), "utf8");
  browser = await chromium.launch({ channel: "chrome", headless: true });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type Scenario = "failfirst" | "late" | "newsession" | "loaded";

async function run(scenario: Scenario) {
  const page = await browser.newPage({ viewport: { width: 360, height: 600 } });
  try {
    await page.setContent("<!doctype html><html><body class='popup'><div id='root'></div></body></html>");
    await page.evaluate(() => {
      const g = window as any;
      g.__handlers = {};
      g.chrome = {
        runtime: {
          sendMessage: async (req: any) => { const h = g.__handlers[req.type]; if (!h) return { ok: false, error: "unhandled " + req.type, code: "X" }; return h(req); },
          getURL: (p: string) => p,
        },
        storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} }, local: { get: async () => ({}), set: async () => {} } },
        permissions: { request: async () => true },
        tabs: { create: async () => ({}) },
      };
    });
    await page.addScriptTag({ content: bundle });
    return await page.evaluate(async ({ scenario, uri }) => {
      const g = window as any;
      g.IS_REACT_ACT_ENVIRONMENT = true;
      const h = g.__c.createElement;
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const ok = (data: unknown) => ({ ok: true, data });
      const old = { topic: "old", name: "Old DEX", origin: "https://old.example", icon: null, expiresAt: Date.now() + 1e8 };
      const fresh = { topic: "new", name: "New DEX", origin: "https://new.example", icon: null, expiresAt: Date.now() + 1e8 };
      let sessions = [old];
      let failList = scenario === "failfirst";
      let release: (() => void) | null = null;
      g.__handlers.listConnections = async () => {
        if (failList) { failList = false; return { ok: false, error: "temporary failure", code: "X" }; }
        if (scenario === "late" && !release) await new Promise<void>((r) => { release = r; });
        return ok({ sites: [], walletConnect: sessions });
      };
      g.__handlers.wcPair = async () => ok(null);
      const navs: any[] = [];
      const root = g.__c.createRoot(document.getElementById("root"));
      await g.__c.act(async () => { root.render(h(g.__c.ConnectedSites, { nav: (r: any) => navs.push(r), mode: "walletconnect" })); });
      if (scenario !== "late") await sleep(200);
      const ta = document.querySelector("[data-testid=wc-uri]") as HTMLTextAreaElement;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, uri);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(50);
      (document.querySelector("[data-testid=wc-pair]") as HTMLButtonElement).click();
      await sleep(100);
      if (scenario === "late") (release as unknown as () => void)();
      await sleep(400);
      const navsBeforeApproval = navs.map((n) => n.name);
      if (scenario === "newsession") {
        sessions = [old, fresh];
        await sleep(1600);
      }
      return { navsBeforeApproval, navs: navs.map((n) => n.name), waiting: !!document.querySelector("[data-testid=wc-waiting]") };
    }, { scenario, uri: URI });
  } finally {
    await page.close();
  }
}

describe("BH-9 W2: WalletConnect auto-navigation baseline", () => {
  it("does not jump Home on a pre-existing session when the first session-list load failed", async () => {
    const r = await run("failfirst");
    expect(r.navsBeforeApproval).not.toContain("home");
  }, 60_000);

  it("does not jump Home on a pre-existing session when Connect is clicked before the list loads", async () => {
    const r = await run("late");
    expect(r.navsBeforeApproval).not.toContain("home");
  }, 60_000);

  it("still returns Home once a genuinely new session is approved", async () => {
    const r = await run("newsession");
    expect(r.navsBeforeApproval).not.toContain("home");
    expect(r.navs).toContain("home");
  }, 60_000);

  it("control: list already loaded, pre-existing session does not navigate", async () => {
    const r = await run("loaded");
    expect(r.navsBeforeApproval).not.toContain("home");
    expect(r.waiting).toBe(true);
  }, 60_000);
});
