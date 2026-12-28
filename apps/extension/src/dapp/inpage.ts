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
  const info = Object.freeze({ uuid: "6f1f3c1e-4b9a-4c55-9a0e-5d1a2b3c4d5e", name: "PQ Wallet", icon: "data:image/png;base64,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", rdns: "finance.qms.wallet" });
  const detail = Object.freeze({ info, provider });
  const announce = () => { window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail })); };
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
  send({ ping: true });
})();

export {};
