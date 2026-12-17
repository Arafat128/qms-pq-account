import { describe, expect, it } from "vitest";
import { WC_PROJECT_ID, parseWcUri, planSession, sessionLive, verifyStatus, wcOrigin } from "../src/shared/wcPolicy";
import { checkWcRequest, sessionAddress, wcInfo } from "../src/background/wcHost";
import { ProviderError } from "../src/shared/dapp";

const TOPIC = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", KEY = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const A = "0x00000000000000000000000000000000000000a1";
const uri = (q = "relay-protocol=irn&symKey=" + KEY) => "wc:" + TOPIC + "@2?" + q;
const codeOf = (f: () => unknown) => { try { f(); return "ok"; } catch (e) { return e instanceof ProviderError ? e.code : "other"; } };

describe("WalletConnect pairing links", () => {
  it("accepts a v2 irn link, with or without a future expiry", () => {
    expect(parseWcUri(uri())).toEqual({ ok: true, topic: TOPIC });
    expect(parseWcUri("  " + uri("relay-protocol=irn&symKey=" + KEY + "&expiryTimestamp=2000000000") + " ", 1_000_000_000_000).ok).toBe(true);
    expect(WC_PROJECT_ID).toMatch(/^[0-9a-f]{32}$/);
  });
  it("refuses v1, other relays, missing keys, expired, malformed and oversized links", () => {
    const bad = [
      "wc:" + TOPIC + "@1?bridge=https%3A%2F%2Fx&key=" + KEY, uri("relay-protocol=waku&symKey=" + KEY), uri("relay-protocol=irn"),
      uri("relay-protocol=irn&symKey=12"), uri("relay-protocol=irn&symKey=" + KEY + "&expiryTimestamp=1"),
      uri("relay-protocol=irn&symKey=" + KEY + "&expiryTimestamp=soon"), "https://app.example", "wc:xyz@2?relay-protocol=irn", "wc:" + TOPIC.toUpperCase() + "@2?relay-protocol=irn&symKey=" + KEY,
      uri() + "&x=" + "1".repeat(1000), 42, null,
    ];
    for (const b of bad) expect(parseWcUri(b, 1_000_000_000_000).ok, String(b).slice(0, 60)).toBe(false);
  });
});

describe("Verify API status", () => {
  it("maps VerifyContext to Verified / Domain mismatch / Unverified / Scam", () => {
    expect(verifyStatus({ validation: "VALID", origin: "https://app.example" })).toBe("verified");
    expect(verifyStatus({ validation: "INVALID" })).toBe("mismatch");
    expect(verifyStatus({ validation: "UNKNOWN" })).toBe("unverified");
    expect(verifyStatus({ validation: "VALID", isScam: true })).toBe("scam");
    expect(verifyStatus(null)).toBe("unverified");
    expect(verifyStatus(undefined)).toBe("unverified");
  });
  it("shows Verify's origin first, then the app's claimed URL; only https or localhost", () => {
    expect(wcOrigin({ origin: "https://verified.example/x" }, "https://claimed.example")).toBe("https://verified.example");
    expect(wcOrigin(null, "https://claimed.example/app")).toBe("https://claimed.example");
    expect(wcOrigin({ origin: "javascript:alert(1)" }, "http://evil.example")).toBeNull();
  });
  it("keeps only https icons (remote images aren't loaded) and names unnamed apps", () => {
    expect(wcInfo({ name: "", url: "https://a.example", icon: "http://x/y.png", verify: null }).icon).toBeNull();
    expect(wcInfo({ name: "", url: "https://a.example", icon: "http://x/y.png", verify: null }).name).toBe("Unnamed app");
  });
});

describe("session namespaces: only eip155:19480 and only eth_sendTransaction", () => {
  const ok = (r: ReturnType<typeof planSession>) => { if (!r.ok) throw new Error(r.message); return r; };
  it("grants 19480 and eth_sendTransaction out of a broad optional request, never signing", () => {
    const r = ok(planSession({}, { eip155: { chains: ["eip155:1", "eip155:19480", "eip155:137"], methods: ["eth_sendTransaction", "personal_sign", "eth_signTypedData_v4", "eth_sign"], events: ["accountsChanged", "chainChanged"] } }, A));
    expect(r.namespaces).toEqual({ eip155: { chains: ["eip155:19480"], methods: ["eth_sendTransaction"], events: ["accountsChanged", "chainChanged"], accounts: ["eip155:19480:" + A] } });
    expect(r.requestedMethods).toContain("personal_sign");
  });
  it("accepts a required namespace that is exactly 19480 + eth_sendTransaction (also the inline key form)", () => {
    expect(planSession({ eip155: { chains: ["eip155:19480"], methods: ["eth_sendTransaction"], events: ["accountsChanged"] } }, {}, A).ok).toBe(true);
    expect(planSession({ "eip155:19480": { methods: ["eth_sendTransaction"], events: [] } }, null, A).ok).toBe(true);
  });
  it("rejects proposals that require other chains, signing, or other ecosystems, or never ask for 19480", () => {
    const cases: [Parameters<typeof planSession>[0], Parameters<typeof planSession>[1], string][] = [
      [{ eip155: { chains: ["eip155:1"], methods: ["eth_sendTransaction"] } }, {}, "chains"],
      [{ eip155: { chains: ["eip155:19480", "eip155:1"], methods: [] } }, {}, "chains"],
      [{ eip155: { chains: ["eip155:19480"], methods: ["eth_sendTransaction", "personal_sign"] } }, {}, "methods"],
      [{ eip155: { chains: ["eip155:19480"], methods: ["eth_signTypedData_v4"] } }, {}, "methods"],
      [{ solana: { chains: ["solana:mainnet"], methods: [] } }, {}, "namespaces"],
      [{}, { eip155: { chains: ["eip155:1", "eip155:10"], methods: ["eth_sendTransaction"] } }, "chains"],
      [{}, {}, "chains"],
    ];
    for (const [req, opt, reason] of cases) {
      const r = planSession(req, opt, A);
      expect(r.ok, JSON.stringify(req)).toBe(false);
      if (!r.ok) expect(r.reason).toBe(reason);
    }
  });
});

describe("session expiry and requests", () => {
  it("a session is live only before its expiry (seconds)", () => {
    expect(sessionLive(2_000, 1_999_999)).toBe(true);
    expect(sessionLive(2_000, 2_000_000)).toBe(false);
    expect(sessionLive("2000", 0)).toBe(false);
  });
  it("only eth_sendTransaction on eip155:19480 from the session account goes to approval", () => {
    const base = { chainId: "eip155:19480", method: "eth_sendTransaction", params: [{ from: A, to: A, value: "0x1" }], accounts: ["eip155:19480:" + A] };
    expect(checkWcRequest(base)).toMatchObject({ from: A, to: A, valueWei: 1n });
    expect(codeOf(() => checkWcRequest({ ...base, chainId: "eip155:1" }))).toBe(4902);
    for (const m of ["personal_sign", "eth_sign", "eth_signTypedData_v4"]) expect(codeOf(() => checkWcRequest({ ...base, method: m }))).toBe(4200);
    expect(codeOf(() => checkWcRequest({ ...base, method: "wallet_sendCalls" }))).toBe(4200);
    expect(codeOf(() => checkWcRequest({ ...base, params: [{ from: "0x" + "0".repeat(39) + "9", to: A, value: "0x1" }] }))).toBe(4100);
    expect(codeOf(() => checkWcRequest({ ...base, accounts: ["eip155:1:" + A] }))).toBe(4100);
    expect(sessionAddress(["eip155:1:" + A, "eip155:19480:" + A])).toBe(A);
  });
});
