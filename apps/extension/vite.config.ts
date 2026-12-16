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

export default defineConfig({
  plugins: [react(), noMockCore()],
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
