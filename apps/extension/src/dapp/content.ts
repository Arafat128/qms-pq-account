// Isolated-world bridge between the page and the wallet. The wallet reads the site's origin from the browser's
// sender record of this port, so nothing the page writes can claim another origin.
// Self-contained on purpose (no imports): content scripts load as classic scripts.
(() => {
  const TO_CONTENT = "qms-wallet:content";
  const TO_PAGE = "qms-wallet:inpage";
  const PORT = "qms-dapp";
  const MAX_INFLIGHT = 64;
  let port: chrome.runtime.Port | null = null;
  const inflight = new Set<string>();
  const toPage = (m: Record<string, unknown>) => window.postMessage({ ...m, target: TO_PAGE }, location.origin);

  function open(): chrome.runtime.Port {
    const p = chrome.runtime.connect({ name: PORT });
    p.onMessage.addListener((m: unknown) => {
      if (!m || typeof m !== "object") return;
      const o = m as Record<string, unknown>;
      if (typeof o.id === "string") {
        if (!inflight.delete(o.id)) return;
        toPage(o.error ? { id: o.id, error: o.error } : { id: o.id, result: o.result });
      } else if (typeof o.event === "string") toPage({ event: o.event, data: o.data });
    });
    p.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port === p) port = null;
      for (const id of inflight) toPage({ id, error: { code: 4900, message: "PQ Wallet restarted. Please try again." } });
      inflight.clear();
    });
    port = p;
    p.postMessage({ hello: true });
    return p;
  }

  window.addEventListener("message", (e: MessageEvent) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const d = e.data as Record<string, unknown> | null;
    if (!d || typeof d !== "object" || d.target !== TO_CONTENT) return;
    if (d.ping === true) { toPage({ ready: true }); return; }
    if (typeof d.id !== "string" || d.id.length > 64 || typeof d.method !== "string") return;
    if (inflight.has(d.id)) return;
    if (inflight.size >= MAX_INFLIGHT) { toPage({ id: d.id, error: { code: -32005, message: "Too many requests waiting" } }); return; }
    inflight.add(d.id);
    const msg = { id: d.id, method: d.method, params: d.params };
    // Extension messaging is JSON only: a request it can't carry is refused here, and never costs a new port.
    try { JSON.stringify(msg); } catch {
      inflight.delete(d.id);
      toPage({ id: d.id, error: { code: -32602, message: "params must be JSON" } });
      return;
    }
    const fail = () => {
      inflight.delete(d.id as string);
      toPage({ id: d.id, error: { code: 4900, message: "PQ Wallet is not available. Reload the page and try again." } });
    };
    const live = port;
    try { (live ?? open()).postMessage(msg); } catch {
      // Reopen only once, and only after dropping the old port, so ports can't pile up.
      if (live === null) { fail(); return; }
      try { live.disconnect(); } catch { /* already closed */ }
      if (port === live) port = null;
      for (const id of inflight) if (id !== d.id) toPage({ id, error: { code: 4900, message: "PQ Wallet restarted. Please try again." } });
      inflight.clear();
      inflight.add(d.id);
      try { open().postMessage(msg); } catch { fail(); }
    }
  });
  toPage({ ready: true });
})();

export {};
