const RPC_URL = process.env.QMS_RPC_URL || "https://rpc.testnet.qms.finance";
const BUNDLER_URL = process.env.QMS_BUNDLER_URL || "https://qms-pq-bundler.onrender.com";
const FACTORY = "0xc0e3F6e65979466694C74e10A09019a3279ded21";
const ENTRYPOINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const FACTORY_FROM = 140458;
const ACCOUNT_CREATED = "0x03467e7a38bd81f3ccfb6222d81660c56a88e30914c67cc1558dd41b19af874d";
const USER_OP_EVENT = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
const WINDOW = 100;
const BATCH = 40;
const CACHE_MS = 45_000;
const FAIL_PAUSE_MS = 20_000;
const RPC_TIMEOUT_MS = 10_000;

let cache = { at: 0, data: null };
let inflight = null;
let failedAt = 0;

async function rpcBatch(calls, fetchImpl = fetch) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), RPC_TIMEOUT_MS);
  let r;
  try {
    r = await fetchImpl(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "qms-pq-web" },
      body: JSON.stringify(calls),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!r.ok) throw new Error(`rpc ${r.status}`);
  const json = await r.json();
  const rows = Array.isArray(json) ? json : [json];
  const byId = new Map(rows.map((row) => [row.id, row]));
  return calls.map((call) => {
    const row = byId.get(call.id);
    if (!row || row.error) throw new Error(row?.error?.message || "rpc error");
    return row.result;
  });
}

async function rpc(method, params, fetchImpl = fetch) {
  const [result] = await rpcBatch([{ jsonrpc: "2.0", id: 1, method, params }], fetchImpl);
  return result;
}

async function scanLogs(address, topic, fromBlock, toBlock, fetchImpl) {
  const logs = [];
  const windows = [];
  for (let start = fromBlock; start <= toBlock; start += WINDOW) {
    windows.push([start, Math.min(toBlock, start + WINDOW - 1)]);
  }
  for (let i = 0; i < windows.length; i += BATCH) {
    const slice = windows.slice(i, i + BATCH);
    const calls = slice.map(([from, to], idx) => ({
      jsonrpc: "2.0",
      id: idx + 1,
      method: "eth_getLogs",
      params: [{ fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`, address, topics: [topic] }],
    }));
    const results = await rpcBatch(calls, fetchImpl);
    for (const part of results) logs.push(...part);
  }
  return logs;
}

function topicAddress(topic) {
  return `0x${topic.slice(26)}`.toLowerCase();
}

async function bundlerOnline(fetchImpl = fetch) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetchImpl(BUNDLER_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!r.ok) return false;
    const json = await r.json();
    return json?.result === "0x4c18";
  } catch {
    return false;
  }
}

export async function collectStats(fetchImpl = fetch) {
  const [chainHex, blockHex, bundler] = await Promise.all([
    rpc("eth_chainId", [], fetchImpl),
    rpc("eth_blockNumber", [], fetchImpl),
    bundlerOnline(fetchImpl),
  ]);
  const chainId = Number.parseInt(chainHex, 16);
  const blockNumber = Number.parseInt(blockHex, 16);
  if (chainId !== 19480) throw new Error("unexpected chain");

  const created = await scanLogs(FACTORY, ACCOUNT_CREATED, FACTORY_FROM, blockNumber, fetchImpl);
  const accounts = new Set(created.map((log) => topicAddress(log.topics[1])));
  const ops = await scanLogs(ENTRYPOINT, USER_OP_EVENT, FACTORY_FROM, blockNumber, fetchImpl);
  let pqUserOps = 0;
  let pqUserOpsSucceeded = 0;
  const active = new Set();
  for (const log of ops) {
    const sender = topicAddress(log.topics[2]);
    if (!accounts.has(sender)) continue;
    pqUserOps += 1;
    active.add(sender);
    const successWord = log.data.slice(2 + 64, 2 + 128);
    if (successWord.endsWith("1")) pqUserOpsSucceeded += 1;
  }

  return {
    ok: true,
    live: true,
    source: "qms-testnet-2-rpc",
    network: "QMS Testnet 2",
    chainId,
    blockNumber,
    factory: FACTORY,
    entryPoint: ENTRYPOINT,
    pqAccounts: accounts.size,
    pqAccountsWithUserOps: active.size,
    pqUserOps,
    pqUserOpsSucceeded,
    entryPointUserOps: ops.length,
    bundlerOnline: bundler,
    updatedAt: new Date().toISOString(),
  };
}

function refreshStats(fetchImpl = fetch) {
  if (inflight) return inflight;
  inflight = collectStats(fetchImpl)
    .then((data) => {
      cache = { at: Date.now(), data };
      failedAt = 0;
      return data;
    })
    .catch((err) => {
      failedAt = Date.now();
      throw err;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

function paused() {
  return failedAt !== 0 && Date.now() - failedAt < FAIL_PAUSE_MS;
}

export async function getStats(fetchImpl = fetch) {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  if (paused()) {
    if (cache.data) return { ...cache.data, live: false };
    throw new Error("stats refresh paused");
  }
  if (cache.data) {
    refreshStats(fetchImpl).catch(() => {});
    return cache.data;
  }
  return refreshStats(fetchImpl);
}

export function resetStatsCache() {
  cache = { at: 0, data: null };
  inflight = null;
  failedAt = 0;
}
