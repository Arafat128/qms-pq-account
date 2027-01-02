# PQ Wallet: browser extension

A Manifest V3 extension (Chrome and Edge) for the post-quantum PQAccount on **QMS Testnet 2** (chain 19480). PQ in the
name stands for Post-Quantum.
Built with Vite, React and TypeScript on top of the real `packages/wallet-core`: LMS signing, Argon2id-encrypted vault,
crash-safe one-time-key state, and ERC-4337 UserOperations sent through a bundler. Production builds fail if any mock
core is reachable.

Current version: **v1.3.1**, shown at the bottom of **Settings**. This version adds v2.4 accounts and the guided move from v2.2. Existing v2.2 accounts keep working. The v1.2.1 security fixes remain, see [Security fixes in v1.2.1](#security-fixes-in-v121). To install the published release, download [pq-wallet-extension-v1.3.1.zip](https://github.com/Arafat128/qms-pq-account/releases/download/v1.3.1/pq-wallet-extension-v1.3.1.zip) and extract it. Open `chrome://extensions` or `edge://extensions`, enable **Developer mode**, click **Load unpacked**, and select the extracted folder containing `manifest.json`. **Update to v1.2.1 before rotating keys.**

## Security fixes in v1.2.1

- **Site transactions.** The approval window decodes every common token call: `approve`, `transfer`, `transferFrom`, `increaseAllowance`, `decreaseAllowance` and `setApprovalForAll`. It shows the token, the amount, the holder, and the spender, recipient or operator, plus your balance and the current allowance. An allowance above your balance, or an approval for all tokens, gets the unlimited warning. A look-alike address anywhere in the call gets the look-alike warning. A call the wallet can't decode is shown as **Unknown effect** with a clear warning, never as "0 QMS" or with a friendly title guessed from its selector.
- **Sending.** Once you press **Sign & send**, closing the window, the timer, a site disconnect or a WalletConnect session end no longer tells the site the request was rejected. The site gets the real result, and **Reject** is disabled while the send runs.
- **Fees.** A transaction is signed only at or below the maximum fee you reviewed. If the fee rises, nothing is signed and you review again. A swap's second step is held to the total maximum fee shown for the swap.
- **Swaps.** The quote and review show **Price impact**: how much worse this trade's rate is than a tiny trade on the same route. From 3% the wallet warns; from 10% you must tick a separate confirmation.
- **One-time keys.** If the network reports one-time keys as used but no transaction on chain shows it, and acting on that would skip more than 8 keys, the wallet signs nothing and skips nothing (`CHAIN_UNCONFIRMED`). One wrong RPC answer can no longer use up a key. Adding a backup RPC in Settings gives a second source.
- **Key rotation.** After a rotation the old key is retired at once, but its secret stays sealed in the vault until the new key has been the chain's key for a while and every configured RPC agrees (about 20 blocks with a backup RPC, about 300 blocks with one RPC). If the chain shows the old key again in that time, the wallet goes back to it. Update to v1.2.1 before rotating keys. Wallets through v1.2.0 sign a rotation proposal or cancel below the public bundler's gas minimum, and the bundler rejects those operations.
- **Storage.** Extension storage is readable only by the wallet's own pages and service worker, not by content scripts.

## Rollout

Move the Render bundler to `main` only after v1.2.1 is released and installed. Testers must update to v1.2.1 before rotating keys.

## Using v1.2.0

- **Swap:** Click **Swap** on Home to trade the five built-in tokens WQMS, USDC, USDT, WETH and WBTC on QWAP. The wallet compares direct and WQMS-routed quotes and chooses the higher output. Default slippage is 0.5%, with 0.1% and 1% also available. If needed, an approval for the exact amount is sent before the swap. Review shows **Minimum received**. Native QMS must first be wrapped to WQMS; the swap screen does not support native QMS or custom tokens.
- **Balances:** Cached balances appear immediately while the wallet updates them. Temporary failures are retried automatically. The wallet shows a loading state when no cached balance exists and an error or warning with **Retry** if loading fails. Home truncates balances to up to six decimal places and shows the full value on hover; Send and Max use exact values.
- **Open in tab:** Use the header button in the popup to open the wallet centered in a browser tab.

See [Using PQ Wallet v1.2.0](../../docs/using-pq-wallet.md) for the full guide and the swap and balance fixes included before this release.

## Build from source

```bash
cd apps/extension
npm install
npm run build        # type-checks, then builds dist/ (load this folder unpacked)
npm test             # unit tests (validation, message schema, error mapping, real-core address check)
npm run e2e          # headless end-to-end run against the real core, writes screenshots to docs/extension/
```

`npm run e2e` uses Playwright's Chromium by default. Set `EXT_BROWSER` to `msedge`, `chrome` or a browser executable path to
pick another browser. Branded Chrome 137+ ignores `--load-extension`, so use Edge, Chromium or Chrome for Testing.

**Stale service-worker cache.** A saved browser profile (for example the live run with `--resume`) can keep running an
older build of `background.js` from its cached service-worker scripts, even after `npm run build`. If a rebuilt extension
still behaves like the previous build, close the browser and delete the profile's `Default\Service Worker\ScriptCache`
folder, or bump `version` in `public/manifest.json` and rebuild, so the browser loads the new service worker.

## Architecture

```
popup.html / onboarding.html  (React UI, no secrets, no storage writes)
        │  chrome.runtime.sendMessage, typed + schema-validated
        ▼
background.js  (MV3 service worker, the only place secrets live)
  ├─ router: sender check → parseRequest() → handler → { ok, data } | { ok:false, code, error }
  ├─ auto-lock: idle timer (1/5/15/30/60 min, default 5); passive reads don't count as activity
  ├─ review tokens: reviewSend() → single-use reviewId (2 min) → send(reviewId)
  ├─ exclusive(): serialises every state-changing core call (no two sends race for a leaf)
  ├─ unlock throttle: exponential back-off after 3 wrong passphrases, persisted
  └─ core/index.ts  builds the wallet core
        ├─ WalletCore  (packages/wallet-core: LMS signer, Argon2id vault, leaf store, UserOp builder)
        ├─ ChainReader (RPC from settings; hardened fetch: no credentials, no redirects, 30 s timeout)
        └─ StorageAdapter = ChromeStorageAdapter(chrome.storage.local, "core:")
```

| Path | What it is |
| --- | --- |
| `src/core/types.ts` | `WalletCore`, `StorageAdapter`, `ChainReader` and result types: the contract with wallet-core |
| `src/core/index.ts` | `createWalletCore()` / `createChainReader()` over the settings' RPC and bundler; leaf scans back off on rate limits |
| `src/shared/swap.ts` | QWAP swap tokens, routes, slippage and transaction encoding |
| `src/background/balanceCache.ts` | Session-only balance cache, cleared when the wallet locks |
| `src/core/chain.ts` | `RpcChain` (eth_getBalance / gasPrice / getCode / chainId with timeouts) |
| `src/shared/coreErrors.ts` | User-facing text for every core error code |
| `src/background/` | Service worker and the `chrome.storage` `StorageAdapter` |
| `src/shared/` | Message schema + validator, EIP-55 address checks, exact decimal→wei parsing, passphrase meter |
| `src/ui/popup/` | Popup and full browser tab: unlock, home, send and swap → review → sent, receive, activity, accounts, backup, settings, rotation |
| `src/ui/onboarding/` | Full-page flow: welcome, create passphrase, required backup, done, restore |
| `e2e/run.mjs` | Headless end-to-end run with screenshots |

## Permissions

```json
"permissions": ["storage", "alarms", "notifications", "offscreen"],
"host_permissions": ["https://rpc.testnet.qms.finance/*", "https://qms-pq-bundler.onrender.com/*", "http://127.0.0.1:4337/*"],
"optional_host_permissions": ["https://*/*", "http://127.0.0.1/*", "http://localhost/*"],
"externally_connectable": { "ids": [], "matches": [] }
```

* No `tabs`, `scripting`, `activeTab`, `clipboardRead`, `downloads` or `<all_urls>`.
* Host access is just the default RPC, the public testnet bundler (`https://qms-pq-bundler.onrender.com`), and optional local bundler dev access. A custom RPC or bundler URL must be https (or http on
  127.0.0.1/localhost); the popup asks for that one origin with `chrome.permissions.request`, and the worker re-checks
  `chrome.permissions.contains` before saving. A custom RPC must also report chain id 19480.
* `alarms` lets the security watch (below) re-check the chain every 5 minutes, including while the wallet is locked.
  It only schedules wake-ups; it grants no network or data access.
* `offscreen` keeps one hidden extension page open while WalletConnect is in use, so the relay connection and pending
  app requests survive while the background sleeps. A 1-minute alarm reopens it if the browser closed it. It holds no
  keys and decides nothing: every app request goes to the background and its approval window.
* Content scripts run on https pages (and http on localhost) to offer the website provider described below. They grant
  no host access: the wallet doesn't read or change page content.
* `notifications` lets the wallet show an operating-system notification when the watch finds a key rotation this
  wallet did not propose, or key use this device did not sign. Notifications show the account label and never contain
  keys or addresses.

## Security watch (R-01)

A thief who holds the signing key can propose their own key and then use up the remaining one-time keys, so the owner
can no longer cancel; after the security delay the thief takes over. The contract limits this, and the wallet warns
early:

* **When it checks.** After every unlock, after this device signs, and every 5 minutes through `chrome.alarms`. Checks
  are read-only RPC calls (`pendingKeyRotation()`, account state, EntryPoint nonces) with rate-limit backoff.
  While unlocked, whether a pending key is this wallet's own comes from the wallet core (`getPendingRotation().isOurs`).
  Locked checks read the chain directly, because the core cannot answer without the unlocked vault.
* **Foreign proposal.** A pending rotation is foreign unless it names exactly the key this wallet prepared. The alert
  shows the time left before it can activate and a **Cancel this rotation** action, which uses the normal cancel flow
  after one confirmation. A recorded proposal whose delay has not started (`executeAfter == 0`, "half-pending") is
  alerted too, with advice to cancel it and propose your own key.
  If your own proposal ends up half-pending, the Key rotation screen says so and offers to cancel it and propose again.
* **Key use elsewhere.** The watch remembers, per account, the chain's leaf usage and this device's own counter. If the
  chain advances further than this device's counter explains, it alerts "Your key may be in use elsewhere" with advice
  to cancel any pending rotation and rotate to a fresh key from a clean device. A key change on chain that this wallet
  did not make is alerted too.
* **While locked.** The vault is unreadable, so the watch compares the chain with a snapshot of the last unlocked
  check kept in `chrome.storage.session`: memory only, cleared when the browser closes, never written to disk. After a
  browser restart, locked checks resume once the wallet is unlocked again. While locked, the watch cannot see this
  device's own later signatures, so leaf-burn detection is conservative.
* Alerts appear on the unlock screen and on Home. Burn alerts stay until dismissed or the key rotates.

* `externally_connectable` is empty and there's no `onMessageExternal` listener. Web pages reach the wallet only through
  the provider's content-script bridge, and the wallet reads each site's origin from the browser, never from the page.

## Content Security Policy

```
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self';
connect-src 'self' https: http://127.0.0.1:* http://localhost:*
            wss://relay.walletconnect.com wss://relay.walletconnect.org https://relay.walletconnect.com https://relay.walletconnect.org
            https://verify.walletconnect.com https://verify.walletconnect.org;
object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

No remote code, no `eval`/`new Function`, no inline script or style tags, no `wasm-unsafe-eval`. Fonts (Space Grotesk,
JetBrains Mono) are bundled. The QR code is drawn as inline SVG. The build output was checked for `eval` and `new Function`.
`connect-src` allows https so a user-chosen RPC works; actual network access is limited to the URLs in settings. The
only other sources are the WalletConnect relay and Verify hosts, and the build fails if any other source is added.
The WalletConnect SDK is pinned to exact versions and bundled; two spots that read globals by computed name are
replaced at build time with fixed-name equivalents, so the build guard stays strict.

Argon2id (64 MiB, t=3) runs in pure JavaScript inside the service worker in 25 ms slices, so no WebAssembly and no
`wasm-unsafe-eval` are needed. Progress is streamed to the open page over a runtime port.

## Security model

* **Secrets only in the service worker.** The vault key and decrypted keys exist only in the worker's memory. The UI
  receives addresses, balances, leaf counts and the *encrypted* backup blob, nothing more. Only the encrypted vault is
  written to `chrome.storage.local` (prefix `core:`). Account labels live inside the encrypted vault; activity and
  known recipients live in an encrypted sidecar keyed from the vault. Plaintext `ext:` metadata holds only flags,
  settings and the active account id.
* **Fail-closed locking.** Locking clears the core, pending reviews and the timer. If the browser suspends the service
  worker, in-memory secrets are gone and the wallet is locked. That's deliberate. While the popup or setup tab is open,
  its status polling keeps the worker alive, but polling never resets the idle timer. Only clicks and key presses do.
* **Validated messaging.** Every message must come from this extension's own popup or onboarding page (`sender.id`,
  `sender.origin`, page URL). It's checked against a strict per-type schema: known type, no extra keys, typed and
  length-bounded fields, address/amount/URL patterns, auto-lock values from a fixed set. Anything else gets `BAD_REQUEST`.
  Internal error details never reach the UI.
* **What you review is what gets signed.** A send is refused if the fee at signing time is above the maximum fee
  you reviewed. `reviewSend` validates the address (EIP-55 checksum, no zero address), parses
  the amount exactly (no floats) and estimates the fee, then returns a random single-use `reviewId` bound to those exact
  parameters for 2 minutes. `send` accepts only that id. A new recipient needs an explicit "I've verified this address"
  tick. Self-sends and contract recipients are flagged too.
* **Backup is the only recovery, so it's mandatory.** Onboarding goes straight from creating the passphrase to the backup
  step. The worker refuses `send` and `executeRotation` until a backup is confirmed. Adding an account or rotating a
  key marks the backup out of date. Adding a backup to an existing wallet merges it (nothing is removed) and requires the
  wallet to be unlocked with a current backup. Every restore asks you to keep using only one device.
* **Passphrases.** At least 12 characters and a strength score of 3/4 or better, enforced in the worker, not just the UI.
  Unlock attempts back off exponentially after 3 failures.
* **Clipboard.** Copies are wiped after 30 s while the page is open, and sensitive copies are also wiped when the page
  closes. Without `clipboardRead` the wallet can't check whether you copied something else since, so it clears
  regardless. Addresses are not secret; this is hygiene.
* **Connecting websites and apps.** PQ Wallet works on QMS Testnet 2 (chain ID 19480) only.
  * *Websites (EIP-1193 / EIP-6963).* The wallet announces itself as "PQ Wallet" (`finance.qms.wallet`) and exposes
    `window.qmsEthereum` (and `window.ethereum` only when no other wallet set it). A site sees no account until you
    approve it in the wallet's own window, which shows the origin your browser reports. Access lasts 7 days and can be
    removed in Settings, Connected sites.
  * *WalletConnect.* Paste an app's `wc:` link in Settings, Connected sites. The approval window shows the app's
    domain and Reown Verify's verdict (Verified, Domain mismatch, Unverified or Known scam). Scam domains can't be
    connected; a mismatch needs an extra confirmation. Sessions are granted only `eip155:19480` and
    `eth_sendTransaction`, and end at their expiry.
  * *Transactions.* Every site or app transaction opens an approval window with the origin, recipient, amount and a
    warning plus data preview for contract calls. It then goes through the same review and send path as the Send
    screen, so every safety check still blocks it, with no override. Closing the window or a 5-minute timeout
    rejects it (4001), unless you already pressed **Sign & send**: then the site gets the real result.
  * *Token calls.* The window decodes `approve`, `transfer`, `transferFrom`, `increaseAllowance`, `decreaseAllowance`
    and `setApprovalForAll` and shows the token, amount and every address involved. Any other call is shown as
    **Unknown effect** with a warning.
  * *No message signing.* `personal_sign`, `eth_sign` and `eth_signTypedData*` are refused (4200): each LMS
    signature uses up a one-time key, so the wallet signs only transactions you review.
  * Read-only calls (balances, blocks, receipts, `eth_call`, gas estimates, logs) go to the configured QMS RPC.
    Connected sites are stored inside the encrypted vault. WalletConnect keeps its own session records in the
    extension's browser storage.
* **Testnet only.** This is unaudited testnet software. Get an external audit before it holds real value.

## Load the extension

1. Build it: `npm install && npm run build` in `apps/extension`, or unzip the release archive.
2. Open `edge://extensions` (or `chrome://extensions`), turn on **Developer mode**, choose **Load unpacked** and select the
   `dist` folder (or the unzipped release folder).
3. The setup tab opens: create a passphrase, then download the encrypted backup. Sending stays disabled until the backup
   is confirmed.
4. Your account address is shown under **Receive**. The account deploys with your first send, so fund it first.
5. The default network is QMS Testnet 2 over the public RPC and the public online bundler at
   `https://qms-pq-bundler.onrender.com`. The public bundler runs on Render's free tier and sleeps after 15 minutes
   of inactivity, so the first transaction after an idle period may take 30–60 seconds to wake up (the wallet retries
   pre-signing estimates automatically). You can also point the bundler URL in Settings at any ERC-4337 v0.7 bundler
   that serves chain 19480.

## Post-quantum scope

* **Post-quantum:** control of the account. Every UserOperation, including deployment, key rotation and limit changes, is
  authorized by an LMS (SHA-256) one-time signature verified on chain. There is no ECDSA owner to steal.
* **Not post-quantum:** the QMS chain itself (validator and consensus keys), the bundler's own ECDSA account that pays
  for `handleOps`, TLS to the RPC and bundler, and the browser and OS around the extension. A quantum attacker who
  breaks those can censor, delay or reorder your operations, but cannot sign for your account.
* LMS keys are stateful: each one-time key may sign once. The wallet records a key as used before signing, cross-checks
  the EntryPoint, and keeps the last 16 keys of every 1,024 for key changes.

## Residual risks

* **Two devices or storage rollback (QMS-07).** Two copies of one backup that both sign can reuse a one-time key. Restores
  start on a fresh random range and resyncs add jitter, which makes this unlikely but not impossible. Use one device.
* **Spending policy scope (QMS-08).** Live PQAccountV2.2 accounts cap native QMS only. Account source v2.4 adds
  per-token ERC-20 daily caps, which take effect only after a new factory is deployed and accounts migrate. NFT
  transfers remain uncapped. The UTC-day window allows up to twice the limit across midnight.
* **Swaps.** QWAP swaps use the live PQAccountV2.2 accounts, which do not enforce per-token ERC-20 daily caps. If an approval succeeds and the following swap fails, the approval may remain. The wallet warns about this.
* **No external audit.** This is testnet software; get an audit before it holds real value.

## Screenshots

Existing screenshots show earlier versions, so they may not include the Swap and Open in tab buttons added in v1.2.0. `docs/extension/` holds `e2e-results.json` from the headless end-to-end run. `docs/extension/real/` holds one
screenshot per screen from the live run of the real extension on QMS Testnet 2, plus `live-run-summary.json`.
