// Starts the hardened public proxy on PORT (all interfaces, as required by the hosting platform) and Pimlico Alto on
// 127.0.0.1:ALTO_INTERNAL_PORT only (loopback.mjs rewrites Alto's wildcard bind), so Alto is never reachable directly.
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createProxyServer } from "./proxy.mjs";

const publicPort = Number(process.env.PORT || 4337);
const internalPort = Number(process.env.ALTO_INTERNAL_PORT || 4338);
const executorKey = (process.env.BUNDLER_EXECUTOR_PRIVATE_KEY || process.env.ALTO_EXECUTOR_PRIVATE_KEYS || "").trim();

if (!executorKey) {
  console.error("[bundler] Missing BUNDLER_EXECUTOR_PRIVATE_KEY (or ALTO_EXECUTOR_PRIVATE_KEYS) environment variable.");
  process.exit(1);
}

const configPath = fileURLToPath(new URL("./alto.config.json", import.meta.url));
const altoBinPath = fileURLToPath(new URL("../node_modules/@pimlico/alto/esm/cli/alto.js", import.meta.url));

const server = createProxyServer({ upstreamHost: "127.0.0.1", upstreamPort: internalPort });
server.listen(publicPort, "0.0.0.0", () => {
  console.log(`[bundler] Hardened proxy listening on 0.0.0.0:${publicPort} -> 127.0.0.1:${internalPort}`);
});

const childEnv = { ...process.env };
delete childEnv.BUNDLER_EXECUTOR_PRIVATE_KEY;
childEnv.ALTO_EXECUTOR_PRIVATE_KEYS = executorKey;
childEnv.ALTO_UTILITY_PRIVATE_KEY = (process.env.ALTO_UTILITY_PRIVATE_KEY || executorKey).trim();

const loopbackPreload = pathToFileURL(fileURLToPath(new URL("../loopback.mjs", import.meta.url))).href;
const alto = spawn(process.execPath, ["--import", loopbackPreload, altoBinPath, "--config", configPath, "--port", String(internalPort)], {
  env: childEnv,
  stdio: "inherit",
});

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[bundler] Received ${signal}, shutting down...`);
  server.close();
  if (alto.exitCode === null && alto.signalCode === null) {
    alto.kill("SIGTERM");
    setTimeout(() => {
      if (alto.exitCode === null && alto.signalCode === null) alto.kill("SIGKILL");
    }, 5_000).unref();
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

alto.on("exit", (code, signal) => {
  server.close();
  if (shuttingDown) {
    process.exit(0);
  }
  console.error(`[bundler] Alto exited unexpectedly (code=${code}, signal=${signal})`);
  process.exit(code || 1);
});
