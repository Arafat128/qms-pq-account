// Live stats implementation (served only through /api/stats).
// Live PQ Wallet metrics from QMS Testnet 2 (chain 19480).

const RPC = 'https://rpc.testnet.qms.finance';
const SCAN = 'https://testnet.qmsscan.io/api';
const CHAIN_ID = 19480;

async function fetchJson(url, opts = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function rpcBatch(calls, timeoutMs = 10000) {
  const j = await fetchJson(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(calls.map((c, i) => ({ jsonrpc: '2.0', id: i, method: c[0], params: c[1] })))
  }, timeoutMs);
  if (!Array.isArray(j)) throw new Error('batch unsupported');
  const out = new Array(calls.length);
  for (const item of j) {
    if (item.error) throw new Error(item.error.message || 'rpc error');
    out[item.id] = item.result;
  }
  if (out.some((v) => v === undefined)) throw new Error('incomplete rpc batch');
  return out;
}

async function head() {
  const [blockHex, chainHex] = await rpcBatch([['eth_blockNumber', []], ['eth_chainId', []]]);
  const chainId = parseInt(chainHex, 16);
  if (chainId !== CHAIN_ID) throw new Error('unexpected chain');
  return { blockNumber: parseInt(blockHex, 16), chainId };
}

// Explorer (Blockscout) logs for a block range. One response holds at most SCAN_PAGE rows.
const SCAN_PAGE = 1000;
async function scanRange(address, topic0, fromBlock, toBlock) {
  const url = SCAN + '?module=logs&action=getLogs&address=' + address + '&fromBlock=' + fromBlock + '&toBlock=' + toBlock + '&topic0=' + topic0;
  const j = await fetchJson(url, {}, 9000);
  if (!Array.isArray(j.result)) throw new Error('scan logs unavailable');
  return j.result;
}

// Full history: when a range comes back full (possibly truncated at SCAN_PAGE rows), split it in half and
// query both halves, so no event is lost once a contract passes 1000 logs.
async function scanLogs(address, topic0, fromBlock, toBlock, depth = 0) {
  const logs = await scanRange(address, topic0, fromBlock, toBlock);
  if (logs.length < SCAN_PAGE) return logs;
  if (fromBlock >= toBlock || depth > 24) throw new Error('scan range cannot be split');
  const mid = Math.floor((fromBlock + toBlock) / 2);
  const [left, right] = await Promise.all([
    scanLogs(address, topic0, fromBlock, mid, depth + 1),
    scanLogs(address, topic0, mid + 1, toBlock, depth + 1),
  ]);
  return left.concat(right);
}

// Fallback when the explorer is unavailable: the public RPC only allows 100-block eth_getLogs
// ranges, so scan [fromBlock, latest] in 100-block chunks using small JSON-RPC batches.
async function chunkedLogs(address, topic0, fromBlock, latest, budgetMs = 20000) {
  const started = Date.now();
  const ranges = [];
  for (let s = fromBlock; s <= latest; s += 100) ranges.push([s, Math.min(latest, s + 99)]);
  const logs = [];
  for (let g = 0; g < ranges.length; g += 10) {
    if (Date.now() - started > budgetMs) throw new Error('log scan budget exceeded');
    const part = ranges.slice(g, g + 10);
    const res = await rpcBatch(part.map(([s, e]) => ['eth_getLogs', [{
      address, topics: topic0 ? [topic0] : undefined, fromBlock: '0x' + s.toString(16), toBlock: '0x' + e.toString(16)
    }]]), 10000);
    for (const arr of res) logs.push(...arr);
  }
  return logs;
}

function topicAddress(topic) {
  return '0x' + topic.slice(26).toLowerCase();
}

const FACTORY = '0xc0e3F6e65979466694C74e10A09019a3279ded21';
const ENTRYPOINT = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
const BUNDLER = 'https://qms-pq-bundler.onrender.com';
// Deployed PQAccountV2.2 factory emits AccountCreated(address indexed account, bytes16 I, bytes32 root, uint128 dailyLimit, uint256 salt)
const TOPIC_ACCOUNT_CREATED = '0x03467e7a38bd81f3ccfb6222d81660c56a88e30914c67cc1558dd41b19af874d';
// EntryPoint v0.7 UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)
const TOPIC_USEROP = '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f';
const FACTORY_DEPLOY_BLOCK = 140458;
const ENTRYPOINT_DEPLOY_BLOCK = 89519;

const SNAPSHOT = { pqAccounts: 16, pqUserOps: 84, entryPointUserOps: 621, bundlerOnline: true };
const FRESH_MS = 30_000;
// After a failed refresh, wait before asking the RPC and explorer again.
const FAIL_PAUSE_MS = 20_000;
// Last good live result on this instance, served when a refresh fails.
let lastGood = null;
let inflight = null;
let failedAt = 0;
let lastFailure = null;

async function accountLogs(latest) {
  try {
    const logs = await scanLogs(FACTORY, TOPIC_ACCOUNT_CREATED, FACTORY_DEPLOY_BLOCK, latest);
    return logs.map(l => ({ account: topicAddress(l.topics[1]) }));
  } catch (e) {}
  const logs = await chunkedLogs(FACTORY, TOPIC_ACCOUNT_CREATED, FACTORY_DEPLOY_BLOCK, latest);
  return logs.map(l => ({ account: topicAddress(l.topics[1]) }));
}

async function userOpLogs(latest) {
  try {
    const logs = await scanLogs(ENTRYPOINT, TOPIC_USEROP, ENTRYPOINT_DEPLOY_BLOCK, latest);
    return logs.map(l => ({ sender: topicAddress(l.topics[2]), data: l.data }));
  } catch (e) {}
  const logs = await chunkedLogs(ENTRYPOINT, TOPIC_USEROP, ENTRYPOINT_DEPLOY_BLOCK, latest, 25000);
  return logs.map(l => ({ sender: topicAddress(l.topics[2]), data: l.data }));
}

async function bundlerStatus() {
  try {
    const j = await fetchJson(BUNDLER, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] })
    }, 12000);
    return parseInt(j.result, 16) === CHAIN_ID;
  } catch (e) {
    return false;
  }
}

async function collectLive() {
  const bundlerPromise = bundlerStatus();
  const { blockNumber, chainId } = await head();
  const [accounts, userOps, bundlerOnline] = await Promise.all([
    accountLogs(blockNumber), userOpLogs(blockNumber), bundlerPromise
  ]);
  const set = new Set(accounts.map(a => a.account));
  const pqOps = userOps.filter(u => set.has(u.sender));
  // data = nonce, success, actualGasCost, actualGasUsed
  const pqOk = pqOps.filter(u => u.data && parseInt(u.data.slice(2 + 64, 2 + 128), 16) === 1).length;
  const activeAccounts = new Set(pqOps.map(u => u.sender)).size;
  return {
    ok: true,
    live: true,
    source: 'qms-testnet-2-rpc',
    network: 'QMS Testnet 2',
    chainId,
    blockNumber,
    factory: FACTORY,
    entryPoint: ENTRYPOINT,
    pqAccounts: set.size,
    pqAccountsWithUserOps: activeAccounts,
    pqUserOps: pqOps.length,
    pqUserOpsSucceeded: pqOk,
    entryPointUserOps: userOps.length,
    bundlerOnline,
    updatedAt: new Date().toISOString()
  };
}

function refresh() {
  if (!inflight) {
    inflight = collectLive()
      .then((data) => { lastGood = { at: Date.now(), data }; failedAt = 0; lastFailure = null; return data; })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

function paused() {
  return failedAt !== 0 && Date.now() - failedAt < FAIL_PAUSE_MS;
}

async function failureBody() {
  if (lastGood) return { ...lastGood.data, live: false, source: 'cache' };
  if (lastFailure) return lastFailure;
  const bundlerOnline = await bundlerStatus().catch(() => false);
  lastFailure = {
    ok: false,
    live: false,
    source: 'snapshot',
    network: 'QMS Testnet 2',
    chainId: CHAIN_ID,
    ...SNAPSHOT,
    bundlerOnline,
    updatedAt: null
  };
  return lastFailure;
}

async function coreHandler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (lastGood && Date.now() - lastGood.at < FRESH_MS) {
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=60');
    res.status(200).json(lastGood.data);
    return;
  }
  if (paused()) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(await failureBody());
    return;
  }
  try {
    const data = await refresh();
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=60');
    res.setHeader('Vercel-CDN-Cache-Control', 'public, s-maxage=30, stale-while-revalidate=60');
    res.status(200).json(data);
  } catch (err) {
    failedAt = Date.now();
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(await failureBody());
  }
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

function originAllowed(origin, host) {
  if (!origin) return true;
  try {
    const url = new URL(origin);
    if (host && url.host === host) return true;
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return true;
  } catch {
    return false;
  }
  return false;
}

module.exports = async function handler(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  res.setHeader('Vary', 'Origin');
  const origin = req.headers.origin;
  if (!originAllowed(origin, req.headers.host)) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(403).json({ ok: false, error: 'origin not allowed' });
    return;
  }
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, OPTIONS');
    res.status(405).json({ ok: false });
    return;
  }
  return coreHandler(req, res);
};

module.exports.resetStatsCache = function resetStatsCache() { lastGood = null; inflight = null; failedAt = 0; lastFailure = null; };
