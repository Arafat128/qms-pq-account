// Preloaded with "node --import" before Pimlico Alto. Alto 0.0.21 hardcodes host "0.0.0.0" for its RPC server,
// which would expose it on every network interface. This rewrites wildcard binds to loopback (127.0.0.1), so Alto
// is only reachable from this machine. External traffic, when needed, goes through the hardened proxy
// (bundler/public/proxy.mjs), which forwards to Alto over 127.0.0.1.
import net from "node:net";

const WILDCARD = new Set(["0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0"]);
const listen = net.Server.prototype.listen;

// Node treats a missing, null or empty host as "all interfaces".
function isWildcard(host) {
  return host === undefined || host === null || host === "" || WILDCARD.has(host);
}

net.Server.prototype.listen = function (...args) {
  const first = args[0];
  if (first && typeof first === "object" && !("fd" in first)) {
    // listen(options[, cb]); options with `path` is a pipe/unix socket and has no host.
    if (!("path" in first) && isWildcard(first.host)) args[0] = { ...first, host: "127.0.0.1" };
  } else if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    // listen(port[, host][, backlog][, cb]): a string second argument is the host, anything else is backlog/callback.
    if (typeof args[1] === "string") {
      if (isWildcard(args[1])) args[1] = "127.0.0.1";
    } else if (args[1] === null || args[1] === undefined || typeof args[1] === "number" || typeof args[1] === "function") {
      args.splice(1, 0, "127.0.0.1");
    }
  }
  return listen.apply(this, args);
};
