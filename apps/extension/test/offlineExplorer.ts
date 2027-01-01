// Unit tests must not query the public explorer. Individual tests can replace fetch to supply explorer data.
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://testnet.qmsscan.io/api/v2/addresses/") && url.endsWith("/token-balances")) {
    return Promise.resolve(new Response("[]", { status: 200, headers: { "content-type": "application/json" } }));
  }
  return realFetch(input, init);
}) as typeof fetch;
