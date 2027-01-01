/// <reference types="vitest" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { readFileSync } from "node:fs";
import { checkManifestCsp, checkManifestExternal, scanCode } from "./buildGuard";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/** Entries the manifest names directly. inpage and content load as classic scripts, so they must be self-contained. */
const FIXED_ENTRIES = new Set(["background", "inpage", "content"]);
const CLASSIC_SCRIPTS = new Set(["inpage.js", "content.js"]);
const selfContained = (): Plugin => ({
  name: "qms-self-contained-content-scripts",
  apply: "build",
  generateBundle(_, bundle) {
    for (const f of Object.values(bundle)) {
      if (f.type !== "chunk" || !CLASSIC_SCRIPTS.has(f.fileName)) continue;
      if (f.imports.length || f.dynamicImports.length || f.exports.length || /^\s*(?:import|export)\b/m.test(f.code)) this.error(f.fileName + " must be a self-contained classic script (no imports or exports)");
    }
  },
});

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


// R5: a production build must contain no dynamic code execution (including indirect eval forms) and no remote or
// inline scripts, and the manifest CSP must stay strict. Fails the build otherwise. See buildGuard.ts.
const noRemoteCode = (): Plugin => ({
  name: "qms-no-remote-code",
  apply: "build",
  generateBundle(_, bundle) {
    for (const f of Object.values(bundle)) {
      if (f.type === "asset" && !/\.(js|mjs|html|json)$/.test(f.fileName)) continue;
      const code = f.type === "chunk" ? f.code : typeof f.source === "string" ? f.source : "";
      const hit = scanCode(code)[0];
      if (hit) this.error("Remote or dynamic code (" + hit.rule + ") in " + f.fileName + ": " + hit.excerpt);
      if (f.fileName === "manifest.json") {
        let m: unknown;
        try { m = JSON.parse(code); } catch { this.error("manifest.json is not valid JSON"); }
        const problems = [...checkManifestCsp(m), ...checkManifestExternal(m)];
        if (problems.length) this.error("Manifest is not strict: " + problems.join("; "));
      }
    }
  },
  closeBundle() {
    const manifest = JSON.parse(readFileSync(here("./public/manifest.json"), "utf8"));
    const problems = [...checkManifestCsp(manifest), ...checkManifestExternal(manifest)];
    if (problems.length) this.error("Manifest is not strict: " + problems.join("; "));
  },
});

/**
 * WalletConnect Core keeps a process-wide instance under a computed globalThis key. The offscreen page runs one Core,
 * so that sharing is cut out of the pinned SDK at build time (the guard keeps refusing computed global access).
 * Fails the build if the pinned code changes shape.
 */
const wcNoGlobalCore = (): Plugin => ({
  name: "qms-wc-no-global-core",
  enforce: "pre",
  transform(code, id) {
    if (!/[\/]@walletconnect[\/]core[\/]dist[\/]index.js$/.test(id)) return null;
    const a = code.indexOf('getGlobalCore(t=""){'), b = code.indexOf("isGlobalCoreDisabled(){");
    if (a < 0 || b < a) this.error("@walletconnect/core changed: review the global-core patch in vite.config.ts");
    return { code: code.slice(0, a) + 'getGlobalCore(t=""){}setGlobalCore(t){}' + code.slice(b), map: null };
  },
});
export default defineConfig({
  plugins: [react(), wcNoGlobalCore(), noMockCore(), noRemoteCode(), selfContained()],
  base: "/",
  // The WalletConnect SDK reads globals with window[name]; this shim does the same with fixed names (see the file).
  resolve: { alias: { "@walletconnect/window-getters": here("./src/dapp/shims/windowGetters.ts") } },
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
        offscreen: here("./offscreen.html"),
        background: here("./src/background/index.ts"),
        inpage: here("./src/dapp/inpage.ts"),
        content: here("./src/dapp/content.ts"),
      },
      output: {
        entryFileNames: (c) => (FIXED_ENTRIES.has(c.name) ? c.name + ".js" : "assets/[name]-[hash].js"),
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  test: { environment: "node", setupFiles: ["./test/offlineExplorer.ts"], include: ["src/**/*.test.ts", "test/**/*.test.ts"] },
});
