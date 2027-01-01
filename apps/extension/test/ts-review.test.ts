import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { boot, RECIPIENT } from "./harness";
import { DEFAULT_TOKENS, parseTokenAmount } from "../src/shared/tokens";
import { fetchTokenMeta } from "../src/core/chain";
import { parseRequest } from "../src/shared/messages";
import { Review } from "../src/ui/popup/screens/Send";

const USDC = DEFAULT_TOKENS.find(t => t.symbol === "USDC")!.address;
const FAKE = "0x2222222222222222222222222222222222222222";
const word = (n: bigint | number) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const encStr = (s: string) => {
 const b = Buffer.from(s, "utf8");
 return "0x" + (32).toString(16).padStart(64,"0") + b.length.toString(16).padStart(64,"0") + b.toString("hex").padEnd(Math.ceil(b.length/32)*64 || 64,"0");
};
const orig = globalThis.fetch;
type Meta = { symbol: string; name: string; decimals: string; code?: string; balance?: string | null };
function mock() {
 const m: any = {
  explorer: [] as string[], explorerValue: "999999999999",
  tokens: {} as Record<string, Meta>,
  version: "2.2", limit: null as any, remaining: null as any, allow: null as any,
  failLimit: false, failRemaining: false, batches: [] as number[], requests: 0,
 };
 m.tokens[USDC.toLowerCase()] = {symbol:"USDC", name:"USD Coin", decimals:word(6), balance:word(5_000_000)};
 globalThis.fetch = (async (url: any, init?: any) => {
  if (String(url).includes("/api/v2/addresses/")) {
   return new Response(JSON.stringify(m.explorer.map((a:string)=> ({token:{address_hash:a,type:"ERC-20",symbol:"EXPLORER",decimals:"36"},value:m.explorerValue}))), {status:200});
  }
  m.requests++;
  const body = JSON.parse(String(init?.body ?? "[]"));
  if (Array.isArray(body)) m.batches.push(body.length);
  const one = (r:any) => {
   const to=String(r.params?.[0]?.to ?? r.params?.[0] ?? "").toLowerCase();
   const t:Meta|undefined=m.tokens[to];
   let result:any="0x";
   let error:any;
   if(r.method==="eth_getCode") result=t ? (t.code ?? "0x60806040") : "0x";
   else if(r.method==="eth_call"){
    const d=String(r.params?.[0]?.data??"");
    if(d==="0x95d89b41") result=t ? (t.code==="0x"?"0x":encStr(t.symbol)):"0x";
    else if(d==="0x06fdde03") result=t ? (t.code==="0x"?"0x":encStr(t.name)):"0x";
    else if(d==="0x313ce567") result=t?.decimals ?? "0x";
    else if(d.startsWith("0x70a08231")){ result=t?.balance ?? null; if(result===null) error={code:-32000,message:"unavailable"}; }
    else if(d==="0xffa1ad74"){ result=m.version==null?"0x":encStr(m.version); if(m.legacy) error={code:3,message:"execution reverted",data:"0x"}; }
    else if(d.startsWith("0xa8a839ed")){result=m.limit ?? "0x"; if(m.failLimit)error={code:-32005,message:"rate limited"}; if(m.legacy) error={code:3,message:"execution reverted",data:"0x"};}
    else if(d.startsWith("0x45bc2138")){result=m.remaining ?? "0x"; if(m.failRemaining)error={code:-32005,message:"rate limited"};}
    else if(d.startsWith("0xb183c1e0")) result=m.allow ?? "0x";
   }
   return error ? {jsonrpc:"2.0",id:r.id,error}:{jsonrpc:"2.0",id:r.id,result};
  };
  return {ok:true,status:200,json:async()=>Array.isArray(body)?body.map(one):one(body)} as any;
 }) as any;
 return m;
}
afterEach(()=>{globalThis.fetch=orig;vi.restoreAllMocks();});



const T = 120_000;
describe("token send review regressions", () => {
  it("TS-01 review warns when a non-built-in token imitates USDC", async () => {
    const m = mock();
    const h = await boot(); await h.setup();
    m.tokens[FAKE] = { symbol: "USDC", name: "USD Coin", decimals: word(6), balance: word(5_000_000) };
    m.explorer = [FAKE];
    const fake = await h.ok<any>({ type: "reviewTokenSend", token: FAKE, to: RECIPIENT, amount: "1" });
    const render = (review: any) => renderToStaticMarkup(React.createElement(Review, { review, nav: () => {}, to: RECIPIENT, amount: "1" }));
    expect(render(fake)).toMatch(/unverified token/i);
    expect(render(fake)).toContain("0x2222222222222222222222222222222222222222");
    const real = await h.ok<any>({ type: "reviewTokenSend", token: USDC, to: RECIPIENT, amount: "1" });
    expect(render(real)).not.toMatch(/unverified token/i);
  }, T);

  it("TS-02 token metadata removes invisible direction and zero-width characters", async () => {
    const m = mock();
    const s = "US" + String.fromCharCode(0x200b) + "D" + String.fromCharCode(0x202e) + "C" + String.fromCharCode(0x2066) + String.fromCharCode(0xfeff);
    m.tokens[FAKE] = { symbol: s, name: s + " Coin", decimals: word(6) };
    const meta = await fetchTokenMeta("http://127.0.0.1", FAKE);
    expect(meta.symbol).toBe("USDC");
    expect(meta.name).toBe("USDC Coin");
    m.tokens[FAKE] = { symbol: "€UR", name: "ユーロ", decimals: word(0) };
    expect(await fetchTokenMeta("http://127.0.0.1", FAKE)).toEqual({ symbol: "€UR", name: "ユーロ", decimals: 0 });
  });

  it("TS-03 a failed V2.4 cap read warns but allows sending, while V2.2 has no cap", async () => {
    const m = mock();
    const h = await boot(); await h.setup();
    const review = () => h.ok<any>({ type: "reviewTokenSend", token: USDC, to: RECIPIENT, amount: "1" });
    m.legacy = true;
    const legacy = await review();
    expect(legacy.insufficient).toBe(false);
    expect(legacy.tokenProblem).toBeNull();
    expect(legacy.tokenCapWarning ?? null).toBeNull();
    m.legacy = false;

    m.version = "2.4"; m.limit = word(10_000_000); m.remaining = word(0); m.allow = word(0);
    expect((await review()).insufficient).toBe(true);
    m.failRemaining = true;
    const remaining = await review();
    m.failRemaining = false; m.failLimit = true;
    const limit = await review();
    for (const r of [remaining, limit]) {
      expect(r.insufficient).toBe(false);
      expect(r.tokenProblem).toBeNull();
      expect(r.tokenCapWarning).toMatch(/daily limit/i);
      const html = renderToStaticMarkup(React.createElement(Review, { review: r, nav: () => {}, to: RECIPIENT, amount: "1" }));
      expect(html).toContain("Token limit unavailable");
    }
    m.failLimit = true;
    expect((await h.ok<any>({ type: "send", reviewId: limit.reviewId })).status).toBe("included");
  }, T);

  it("TS-04 a discovered token remains visible as unavailable when its balance read fails", async () => {
    const m = mock();
    const h = await boot(); await h.setup();
    m.tokens[FAKE] = { symbol: "LP", name: "Liquidity", decimals: word(18), balance: word(10) };
    m.explorer = [FAKE];
    expect((await h.ok<any[]>({ type: "listTokenBalances" })).some(t => t.address === FAKE)).toBe(true);
    m.tokens[FAKE].balance = null;
    const failed = (await h.ok<any[]>({ type: "listTokenBalances" })).find(t => t.address === FAKE);
    expect(failed).toMatchObject({ address: FAKE, balanceRaw: null, detected: true });
    m.tokens[FAKE].balance = word(0);
    expect((await h.ok<any[]>({ type: "listTokenBalances" })).some(t => t.address === FAKE)).toBe(false);
  }, T);

  it("TS-05 Max accepts the exact balance of a supported high-decimal token", async () => {
    const m = mock();
    const h = await boot(); await h.setup();
    const balance = 1000n * 10n ** 36n + 111111111111111111111111111111111111n;
    m.tokens[FAKE] = { symbol: "HIGH", name: "High precision", decimals: word(36), balance: word(balance) };
    await h.ok({ type: "addToken", address: FAKE });
    const amount = "1000." + "1".repeat(36);
    expect(parseTokenAmount(amount, 36)).toBe(balance);
    const r = await h.call<any>({ type: "reviewTokenSend", token: FAKE, to: RECIPIENT, amount });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect((r.data as any).token.amountRaw).toBe(balance.toString());
      expect((r.data as any).insufficient).toBe(false);
    }
    expect(parseRequest({ type: "reviewTokenSend", token: FAKE, to: RECIPIENT, amount: "1".repeat(75) })).toBeFalsy();
  }, T);

  it("TS-06 signing is refused if the token balance dropped or became unavailable after review", async () => {
    const m = mock();
    const h = await boot(); await h.setup();
    const first = await h.ok<any>({ type: "reviewTokenSend", token: USDC, to: RECIPIENT, amount: "5" });
    const second = await h.ok<any>({ type: "reviewTokenSend", token: USDC, to: RECIPIENT, amount: "1" });
    expect(first.insufficient).toBe(false);
    expect(second.insufficient).toBe(false);
    const before = h.net.sent.length;
    m.tokens[USDC.toLowerCase()].balance = word(0);
    expect((await h.call<any>({ type: "send", reviewId: first.reviewId })).ok).toBe(false);
    m.tokens[USDC.toLowerCase()].balance = null;
    expect((await h.call<any>({ type: "send", reviewId: second.reviewId })).ok).toBe(false);
    expect(h.net.sent.length).toBe(before);
  }, T);
});
