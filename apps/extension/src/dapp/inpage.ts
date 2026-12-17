// Runs in the page's own JavaScript world. It holds no keys and no wallet state: every request goes to the
// isolated content script, and from there to the wallet, which checks the site's origin itself.
// Self-contained on purpose (no imports): it is injected as a classic script.
interface Pending { resolve: (v: unknown) => void; reject: (e: unknown) => void; method: string }
type Listener = (...args: unknown[]) => void;

(() => {
  const w = window as Window & { qmsEthereum?: unknown; ethereum?: unknown };
  if (w.qmsEthereum !== undefined) return;
  const TO_CONTENT = "qms-wallet:content";
  const TO_PAGE = "qms-wallet:inpage";
  const CHAIN = "0x4c18";
  const pending = new Map<string, Pending>();
  const listeners = new Map<string, Set<Listener>>();
  const queue: Record<string, unknown>[] = [];
  let ready = false;
  let accounts: string[] = [];

  class ProviderRpcError extends Error {
    constructor(public code: number, message: string, public data?: unknown) { super(message); }
  }
  const send = (m: Record<string, unknown>) => window.postMessage({ ...m, target: TO_CONTENT }, location.origin);
  const post = (m: Record<string, unknown>) => { if (ready) send(m); else queue.push(m); };
  const emit = (event: string, ...args: unknown[]) => {
    for (const f of [...(listeners.get(event) ?? [])]) {
      try { f(...args); } catch (e) { setTimeout(() => { throw e; }, 0); }
    }
  };
  const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const setAccounts = (next: unknown) => {
    const list = Array.isArray(next) ? next.filter((x): x is string => typeof x === "string") : [];
    if (sameList(list, accounts)) return;
    accounts = list;
    emit("accountsChanged", [...list]);
  };

  window.addEventListener("message", (e: MessageEvent) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const d = e.data as Record<string, unknown> | null;
    if (!d || typeof d !== "object" || d.target !== TO_PAGE) return;
    if (d.ready === true) {
      if (ready) return;
      ready = true;
      for (const m of queue.splice(0)) send(m);
      emit("connect", { chainId: CHAIN });
      return;
    }
    if (typeof d.id === "string") {
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      const err = d.error as { code?: unknown; message?: unknown; data?: unknown } | undefined;
      if (err && typeof err === "object") { p.reject(new ProviderRpcError(Number(err.code) || -32603, String(err.message ?? "Request failed"), err.data)); return; }
      if (p.method === "eth_accounts" || p.method === "eth_requestAccounts") setAccounts(d.result);
      p.resolve(d.result);
      return;
    }
    if (d.event === "hello") setAccounts((d.data as { accounts?: unknown } | undefined)?.accounts);
    else if (d.event === "accountsChanged") setAccounts(d.data);
    else if (d.event === "chainChanged") emit("chainChanged", CHAIN);
    else if (d.event === "disconnect") emit("disconnect", new ProviderRpcError(4900, "Disconnected from PQ Wallet"));
  });

  const request = (args: unknown): Promise<unknown> => {
    const a = args as { method?: unknown; params?: unknown } | null;
    if (!a || typeof a !== "object" || typeof a.method !== "string") return Promise.reject(new ProviderRpcError(-32600, "Invalid request"));
    let params: unknown;
    try { params = a.params === undefined ? undefined : JSON.parse(JSON.stringify(a.params)); } catch { return Promise.reject(new ProviderRpcError(-32602, "params must be JSON")); }
    const method = a.method;
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, method });
      post({ id, method, params });
    });
  };
  type Callback = (err: unknown, res: unknown) => void;
  const on = (event: string, f: Listener): unknown => {
    if (typeof f !== "function") return provider;
    let set = listeners.get(event);
    if (!set) listeners.set(event, (set = new Set()));
    set.add(f);
    return provider;
  };
  const off = (event: string, f: Listener): unknown => { listeners.get(event)?.delete(f); return provider; };
  const provider = Object.freeze({
    isQmsWallet: true,
    request,
    on, addListener: on, off, removeListener: off,
    once: (event: string, f: Listener) => { const g: Listener = (...x) => { off(event, g); f(...x); }; return on(event, g); },
    removeAllListeners: (event?: string) => { if (event === undefined) listeners.clear(); else listeners.delete(event); return provider; },
    listenerCount: (event: string) => listeners.get(event)?.size ?? 0,
    isConnected: () => ready,
    enable: () => request({ method: "eth_requestAccounts" }),
    get chainId() { return CHAIN; },
    get networkVersion() { return "19480"; },
    get selectedAddress() { return accounts[0] ?? null; },
    sendAsync: (payload: { id?: unknown; method: string; params?: unknown }, cb: Callback) => {
      request(payload).then((result) => cb(null, { id: payload?.id, jsonrpc: "2.0", result }), (error) => cb(error, null));
    },
    send: (m: unknown, p?: unknown): unknown => {
      if (typeof m === "string") return request({ method: m, params: p });
      if (typeof p === "function") {
        const cb = p as Callback;
        request(m).then((result) => cb(null, { id: (m as { id?: unknown } | null)?.id, jsonrpc: "2.0", result }), (error) => cb(error, null));
        return undefined;
      }
      return request(m);
    },
  });

  Object.defineProperty(window, "qmsEthereum", { value: provider, writable: false, configurable: false, enumerable: false });
  if (w.ethereum === undefined) {
    try { Object.defineProperty(window, "ethereum", { value: provider, writable: true, configurable: true, enumerable: false }); } catch { /* another wallet owns it */ }
  }

  // EIP-6963: announce PQ Wallet next to any other installed wallets.
  const info = Object.freeze({ uuid: "6f1f3c1e-4b9a-4c55-9a0e-5d1a2b3c4d5e", name: "PQ Wallet", icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA5NiA5NiI+PGRlZnM+PGxpbmVhckdyYWRpZW50IGlkPSJnIiB4MT0iMCIgeTE9IjAiIHgyPSIxIiB5Mj0iMSI+PHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjN2M1Y2ZmIi8+PHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjMjJkM2VlIi8+PC9saW5lYXJHcmFkaWVudD48L2RlZnM+PHJlY3Qgd2lkdGg9Ijk2IiBoZWlnaHQ9Ijk2IiByeD0iMjIiIGZpbGw9IiMwYjEwMjAiLz48Y2lyY2xlIGN4PSI0OCIgY3k9IjQ4IiByPSIyNiIgZmlsbD0ibm9uZSIgc3Ryb2tlPSJ1cmwoI2cpIiBzdHJva2Utd2lkdGg9IjgiLz48cGF0aCBkPSJNNjAgNjBsMTQgMTQiIHN0cm9rZT0idXJsKCNnKSIgc3Ryb2tlLXdpZHRoPSI4IiBzdHJva2UtbGluZWNhcD0icm91bmQiLz48Y2lyY2xlIGN4PSI0OCIgY3k9IjQ4IiByPSI3IiBmaWxsPSIjMjJkM2VlIi8+PC9zdmc+", rdns: "finance.qms.wallet" });
  const detail = Object.freeze({ info, provider });
  const announce = () => { window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail })); };
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
  send({ ping: true });
})();

export {};
