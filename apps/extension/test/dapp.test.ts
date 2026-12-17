import { describe, expect, it } from "vitest";
import {
  grantSite, liveSites, normalizeOrigin, parseDappTx, routeDappRequest, senderOrigin, ProviderError, SITE_TTL_MS, SIGN_METHODS,
  type DappContext, type DappTx,
} from "../src/shared/dapp";

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const codeOf = async (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof ProviderError ? e.code : "other"));

function ctx(over: Partial<DappContext> = {}) {
  const calls: string[] = [];
  const c: DappContext = {
    connected: async () => true,
    accounts: async () => [A],
    requestAccounts: async () => { calls.push("requestAccounts"); return [A]; },
    sendTransaction: async (_o: string, tx: DappTx) => { calls.push("send:" + tx.to); return "0x" + "ab".repeat(32); },
    disconnect: async () => { calls.push("disconnect"); },
    rpc: async (m: string) => { calls.push("rpc:" + m); return "0x1"; },
    ...over,
  };
  return { c, calls };
}

describe("site origin", () => {
  it("accepts https and http on localhost only", () => {
    expect(normalizeOrigin("https://app.example/path?q")).toBe("https://app.example");
    expect(normalizeOrigin("http://localhost:5173")).toBe("http://localhost:5173");
    expect(normalizeOrigin("http://127.0.0.1:8080/x")).toBe("http://127.0.0.1:8080");
    for (const bad of ["http://app.example", "file:///c:/x.html", "chrome-extension://abc", "javascript:alert(1)", "https://u:p@app.example", "data:text/html,x", "", 5])
      expect(normalizeOrigin(bad), String(bad)).toBeNull();
  });
  it("comes from the browser's sender record: top frame of a tab, this extension, consistent url", () => {
    const s = { id: "ext", origin: "https://app.example", url: "https://app.example/a", tab: {}, frameId: 0 };
    expect(senderOrigin(s, "ext")).toBe("https://app.example");
    expect(senderOrigin({ ...s, frameId: 1 }, "ext")).toBeNull();
    expect(senderOrigin({ ...s, tab: undefined }, "ext")).toBeNull();
    expect(senderOrigin({ ...s, id: "other" }, "ext")).toBeNull();
    expect(senderOrigin({ ...s, url: "https://evil.example/a" }, "ext")).toBeNull();
    expect(senderOrigin({ ...s, origin: "http://evil.example" }, "ext")).toBeNull();
    expect(senderOrigin(undefined, "ext")).toBeNull();
  });
});

describe("connected sites", () => {
  it("expire after 7 days and drop malformed entries", () => {
    const list = grantSite([], "https://app.example", 1000);
    expect(list[0]!.expiresAt).toBe(1000 + SITE_TTL_MS);
    expect(liveSites(list, 1000 + SITE_TTL_MS - 1)).toHaveLength(1);
    expect(liveSites(list, 1000 + SITE_TTL_MS)).toHaveLength(0);
    expect(liveSites([{ origin: "http://evil.example", connectedAt: 1, expiresAt: 9e15 }, null, "x"], 0)).toHaveLength(0);
    expect(liveSites("nope", 0)).toEqual([]);
  });
  it("granting again refreshes one entry", () => {
    const twice = grantSite(grantSite([], "https://a.example", 1), "https://a.example", 5);
    expect(twice).toHaveLength(1);
    expect(twice[0]!.connectedAt).toBe(5);
  });
});

describe("eth_sendTransaction params", () => {
  it("parses a transfer and a contract call", () => {
    expect(parseDappTx([{ from: A, to: B, value: "0x10" }], A)).toEqual({ from: A, to: B, valueWei: 16n, data: "0x" });
    expect(parseDappTx([{ to: B, data: "0xA9059CBB00" }], null)).toEqual({ from: null, to: B, valueWei: 0n, data: "0xa9059cbb00" });
    expect(parseDappTx([{ to: B, input: "0x1234", value: "0x0", gas: "0x5208", nonce: "0x1", chainId: "0x4c18" }], A).data).toBe("0x1234");
  });
  it("refuses another from, another chain, deployments, empty sends and bad hex", () => {
    const bad: [unknown, number][] = [
      [[{ from: B, to: B, value: "0x1" }], 4100],
      [[{ to: B, value: "0x1", chainId: "0x1" }], 4902],
      [[{ data: "0x6000" }], -32602],
      [[{ to: B }], -32602],
      [[{ to: B, value: "16" }], -32602],
      [[{ to: B, data: "0x123" }], -32602],
      [[{ to: B, data: "0x12", input: "0x34" }], -32602],
      [[{ to: "0x12", value: "0x1" }], -32602],
      [[{ to: B, data: "0x" + "00".repeat(64 * 1024 + 1) }], -32602],
      [[], -32602],
      [[{ to: B, value: "0x1" }, {}], -32602],
    ];
    for (const [p, code] of bad) {
      let got: unknown = "no error";
      try { parseDappTx(p, A); } catch (e) { got = e instanceof ProviderError ? e.code : e; }
      expect(got, JSON.stringify(p).slice(0, 80)).toBe(code);
    }
  });
});

describe("EIP-1193 routing", () => {
  const O = "https://app.example";
  it("answers chain questions for QMS Testnet 2 only", async () => {
    const { c } = ctx();
    expect(await routeDappRequest(c, O, "eth_chainId", undefined)).toBe("0x4c18");
    expect(await routeDappRequest(c, O, "net_version", [])).toBe("19480");
    expect(await routeDappRequest(c, O, "wallet_switchEthereumChain", [{ chainId: "0x4c18" }])).toBeNull();
    expect(await codeOf(routeDappRequest(c, O, "wallet_switchEthereumChain", [{ chainId: "0x1" }]))).toBe(4902);
    expect(await codeOf(routeDappRequest(c, O, "wallet_addEthereumChain", [{ chainId: "0x89" }]))).toBe(4200);
  });
  it("rejects every message-signing method with 4200", async () => {
    const { c, calls } = ctx();
    for (const m of SIGN_METHODS) expect(await codeOf(routeDappRequest(c, O, m, ["0x00", A]))).toBe(4200);
    expect(calls).toEqual([]);
  });
  it("forwards only allowlisted read methods, with a param limit", async () => {
    const { c, calls } = ctx();
    expect(await routeDappRequest(c, O, "eth_blockNumber", [])).toBe("0x1");
    expect(await routeDappRequest(c, O, "eth_getBalance", [A, "latest"])).toBe("0x1");
    expect(await codeOf(routeDappRequest(c, O, "eth_getBalance", [A, "latest", 1]))).toBe(-32602);
    for (const m of ["eth_sendRawTransaction", "debug_traceCall", "eth_subscribe", "wallet_sendCalls", "eth_signUserOperation"]) expect(await codeOf(routeDappRequest(c, O, m, []))).toBe(4200);
    expect(await codeOf(routeDappRequest(c, O, "bad method!", []))).toBe(-32600);
    expect(calls).toEqual(["rpc:eth_blockNumber", "rpc:eth_getBalance"]);
  });
  it("accounts and permissions follow the context", async () => {
    const off = ctx({ connected: async () => false, accounts: async () => [] });
    expect(await routeDappRequest(off.c, O, "eth_accounts", [])).toEqual([]);
    expect(await routeDappRequest(off.c, O, "wallet_getPermissions", [])).toEqual([]);
    expect(await codeOf(routeDappRequest(off.c, O, "eth_sendTransaction", [{ to: B, value: "0x1" }]))).toBe(4100);
    expect(off.calls).toEqual([]);
    const on = ctx();
    expect(await routeDappRequest(on.c, O, "eth_requestAccounts", [])).toEqual([A]);
    expect(await routeDappRequest(on.c, O, "wallet_requestPermissions", [{ eth_accounts: {} }])).toMatchObject([{ parentCapability: "eth_accounts", invoker: O }]);
    expect(await codeOf(routeDappRequest(on.c, O, "wallet_requestPermissions", [{ eth_accounts: {}, snap: {} }]))).toBe(-32602);
    expect(await routeDappRequest(on.c, O, "eth_sendTransaction", [{ to: B, value: "0x1" }])).toMatch(/^0x/);
    await routeDappRequest(on.c, O, "wallet_revokePermissions", [{ eth_accounts: {} }]);
    expect(on.calls).toEqual(["requestAccounts", "requestAccounts", "send:" + B, "disconnect"]);
  });
  it("a locked wallet (connected unknown) still lets the approval window ask to unlock", async () => {
    const { c, calls } = ctx({ connected: async () => null, accounts: async () => [] });
    await routeDappRequest(c, O, "eth_sendTransaction", [{ to: B, value: "0x1" }]);
    expect(calls).toEqual(["send:" + B]);
  });
  it("refuses oversized or non-JSON params", async () => {
    const { c } = ctx();
    expect(await codeOf(routeDappRequest(c, O, "eth_call", ["x".repeat(300_000)]))).toBe(-32602);
    expect(await codeOf(routeDappRequest(c, O, "eth_call", 5))).toBe(-32602);
  });
});
