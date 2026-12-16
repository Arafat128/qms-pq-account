/// <reference types="vitest" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// QMS-03: a production build must never contain a mock wallet core. Fails the build if one is imported or bundled.
const MOCK = /mock(wallet)?core/i;
const noMockCore = (): Plugin => ({
  name: "qms-no-mock-core",
  apply: "build",
  resolveId(id, importer) {
    if (MOCK.test(id)) this.error("MockWalletCore must not be reachable from a build: " + id + (importer ? " (imported by " + importer + ")" : ""));
    return null;
  },
  generateBundle(_, bundle) {
    for (const f of Object.values(bundle)) {
      if (f.type === "chunk" && /MockWalletCore|mockLedger/.test(f.code)) this.error("MockWalletCore found in " + f.fileName);
    }
  },
});


// R5: a production build must contain no dynamic code execution and no remote scripts. Fails the build otherwise.
const REMOTE_CODE: [string, RegExp][] = [
  ["eval(", /(?<![\w$.])eval\s*\(/],
  ["new Function", /\bnew\s+Function\s*\(|(?<![\w$.])Function\s*\(\s*["'\`]/],
  ["remote import", /\bimport\s*\(\s*["'\`](?:https?:)?\/\//],
  ["remote static import", /(?:^|[;\s}])(?:import|export)\b[^;\n]*\bfrom\s*["'](?:https?:)?\/\//],
  ["importScripts", /\bimportScripts\s*\(/],
  ["remote script tag", /<script\b[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//i],
];
const noRemoteCode = (): Plugin => ({
  name: "qms-no-remote-code",
  apply: "build",
  generateBundle(_, bundle) {
    for (const f of Object.values(bundle)) {
      const code = f.type === "chunk" ? f.code : typeof f.source === "string" ? f.source : "";
      for (const [name, re] of REMOTE_CODE) {
        const m = re.exec(code);
        if (m) this.error("Remote or dynamic code (" + name + ") in " + f.fileName + ": " + code.slice(Math.max(0, m.index - 40), m.index + 60).replace(/\s+/g, " "));
      }
    }
  },
});

export default defineConfig({
  plugins: [react(), noMockCore(), noRemoteCode()],
  base: "/",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome116",
    modulePreload: false,
    sourcemap: false,
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        popup: here("./popup.html"),
        onboarding: here("./onboarding.html"),
        background: here("./src/background/index.ts"),
      },
      output: {
        entryFileNames: (c) => (c.name === "background" ? "background.js" : "assets/[name]-[hash].js"),
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  test: { environment: "node", include: ["src/**/*.test.ts", "test/**/*.test.ts"] },
});
