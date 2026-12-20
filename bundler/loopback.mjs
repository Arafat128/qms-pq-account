// Preloaded with "node --import" before Pimlico Alto. Alto 0.0.21 hardcodes host "0.0.0.0" for its RPC server,
// which would expose it on every network interface. This rewrites wildcard binds to loopback (127.0.0.1), so Alto
// is only reachable from this machine. External traffic, when needed, goes through the hardened proxy
// (bundler/public/proxy.mjs), which forwards to Alto over 127.0.0.1.
import net from "node:net";

const WILDCARD = new Set(["0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0"]);
const listen = net.Server.prototype.listen;

net.Server.prototype.listen = function (...args) {
  const first = args[0];
  if (first && typeof first === "object" && !("fd" in first)) {
    const opts = first;
    if (opts.host === undefined || WILDCARD.has(opts.host)) args[0] = { ...opts, host: "127.0.0.1" };
  } else if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    if (typeof args[1] === "string" && WILDCARD.has(args[1])) args[1] = "127.0.0.1";
    else if (args[1] === undefined || typeof args[1] === "function") args.splice(1, 0, "127.0.0.1");
  }
  return listen.apply(this, args);
};
