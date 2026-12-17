import { describe, expect, it } from "vitest";
import { WC_MAX_SESSION_SEC, WC_PROJECT_ID, capSessionExpiries, extractWcUri, parseWcUri, planSession, sessionLive, verifyStatus, wcOrigin } from "../src/shared/wcPolicy";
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


describe("R5-08: wallet-side session expiry cap", () => {
  const TOPIC = "c".repeat(64);
  const DAY = 86400;

  it("a peer that keeps extending cannot push the expiry past the first expiry the wallet saw", () => {
    const t0 = 1_800_000_000;
    const first = capSessionExpiries([{ topic: TOPIC, expiry: t0 + 7 * DAY }], null, t0);
    expect(first.capped.get(TOPIC)).toBe(t0 + 7 * DAY);
    const d6 = capSessionExpiries([{ topic: TOPIC, expiry: t0 + 13 * DAY }], first.next, t0 + 6 * DAY);
    expect(d6.capped.get(TOPIC)).toBe(t0 + 7 * DAY);
    const d8 = capSessionExpiries([{ topic: TOPIC, expiry: t0 + 13 * DAY }], d6.next, t0 + 8 * DAY);
    expect(sessionLive(d8.capped.get(TOPIC), (t0 + 8 * DAY) * 1000)).toBe(false);
  });

  it("a session first seen with a far-future expiry is capped at 7 days from first sight", () => {
    const t0 = 1_800_000_000;
    const r = capSessionExpiries([{ topic: TOPIC, expiry: t0 + 365 * DAY }], null, t0);
    expect(r.capped.get(TOPIC)).toBe(t0 + WC_MAX_SESSION_SEC);
  });

  it("a shorter expiry set by the app is kept, and a forgotten topic starts fresh", () => {
    const t0 = 1_800_000_000;
    const r = capSessionExpiries([{ topic: TOPIC, expiry: t0 + DAY }], null, t0);
    expect(r.capped.get(TOPIC)).toBe(t0 + DAY);
    const gone = capSessionExpiries([], r.next, t0 + 1);
    expect(gone.next[TOPIC]).toBeUndefined();
  });
});

describe("WalletConnect link paste box (extractWcUri)", () => {
  it("takes a plain, URL-encoded or uri= link and gives the wc: link the pairing check accepts", () => {
    const u = uri();
    expect(extractWcUri("  " + u + "\n")).toBe(u);
    expect(extractWcUri(encodeURIComponent(u))).toBe(u);
    expect(extractWcUri("https://app.example/wc?uri=" + encodeURIComponent(u))).toBe(u);
    expect(extractWcUri("myapp://wc?foo=1&uri=" + encodeURIComponent(u) + "#x")).toBe(u);
    for (const raw of ["  " + u, encodeURIComponent(u), "https://app.example/wc?uri=" + encodeURIComponent(u)]) expect(parseWcUri(extractWcUri(raw))).toEqual({ ok: true, topic: TOPIC });
  });
  it("leaves anything else for the pairing check to refuse", () => {
    expect(extractWcUri(42)).toBe("");
    expect(extractWcUri("hello")).toBe("hello");
    expect(extractWcUri("wc%3Azz%")).toBe("wc%3Azz%");
    expect(parseWcUri(extractWcUri("https://app.example/wc?uri=nope")).ok).toBe(false);
    expect(parseWcUri(extractWcUri("x".repeat(5000))).ok).toBe(false);
  });
});
