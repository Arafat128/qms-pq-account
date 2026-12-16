# QMS Quantum Wallet: browser extension

A Manifest V3 extension (Chrome and Edge) for the post-quantum PQAccount on **QMS Testnet 2** (chain 19480).
Built with Vite, React and TypeScript. It currently runs on a **typed mock** of `packages/wallet-core`, behind a single
import, so the real core can be swapped in without touching the UI.

```bash
cd apps/extension
npm install
npm run build        # type-checks, then builds dist/ (load this folder unpacked)
npm test             # unit tests (validation, message schema, passphrase meter, mock core)
npm run e2e          # headless browser end-to-end run, writes screenshots to docs/extension/
```

`npm run e2e` uses Playwright's Chromium by default. Set `EXT_BROWSER` to `msedge`, `chrome` or a browser executable path to
pick another browser. Branded Chrome 137+ ignores `--load-extension`, so use Edge, Chromium or Chrome for Testing.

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
  └─ core/index.ts  ← the one swap point
        ├─ WalletCore  (MockWalletCore today, packages/wallet-core later)
        ├─ ChainReader (MockChain today, RpcChain is implemented and used with the real core)
        └─ StorageAdapter = ChromeStorageAdapter(chrome.storage.local, "core:")
```

| Path | What it is |
| --- | --- |
| `src/core/types.ts` | `WalletCore`, `StorageAdapter`, `ChainReader` and result types: the contract with wallet-core |
| `src/core/index.ts` | `createWalletCore()` / `createChainReader()`: the only place that picks mock or real |
| `src/core/mockCore.ts` | Mock core: PBKDF2 + AES-GCM vault, persisted leaf counter, random hashes. Not a signer. |
| `src/core/chain.ts` | `RpcChain` (eth_getBalance / gasPrice / getCode / chainId with timeouts) and `MockChain` |
| `src/background/` | Service worker and the `chrome.storage` `StorageAdapter` |
| `src/shared/` | Message schema + validator, EIP-55 address checks, exact decimal→wei parsing, passphrase meter |
| `src/ui/popup/` | Popup: unlock, home, send → review → sent, receive, activity, accounts, backup, settings, rotation |
| `src/ui/onboarding/` | Full-page flow: welcome, create passphrase, required backup, done, restore |
| `e2e/run.mjs` | Headless end-to-end run with screenshots |

## Permissions

```json
"permissions": ["storage"],
"host_permissions": ["https://rpc.testnet.qms.finance/*", "http://127.0.0.1:4337/*"],
"optional_host_permissions": ["https://*/*", "http://127.0.0.1/*", "http://localhost/*"],
"externally_connectable": { "ids": [], "matches": [] }
```

* No `tabs`, `scripting`, `activeTab`, `clipboardRead`, `downloads`, `alarms` or `<all_urls>`.
* Host access is just the default RPC and the local bundler. A custom RPC or bundler URL must be https (or http on
  127.0.0.1/localhost); the popup asks for that one origin with `chrome.permissions.request`, and the worker re-checks
  `chrome.permissions.contains` before saving. A custom RPC must also report chain id 19480.
* `externally_connectable` is empty and there's no `onMessageExternal` listener, so no web page or other extension can
  message the wallet.

## Content Security Policy

```
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self';
connect-src 'self' https: http://127.0.0.1:* http://localhost:*;
object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

No remote code, no `eval`/`new Function`, no inline script or style tags, no `wasm-unsafe-eval`. Fonts (Inter,
JetBrains Mono) are bundled. The QR code is drawn as inline SVG. The build output was checked for `eval` and `new Function`.
`connect-src` allows https so a user-chosen RPC works; actual network access is limited to the URLs in settings.

If the real core needs WebAssembly (for example an Argon2id WASM build), add `'wasm-unsafe-eval'` to `script-src`.
It allows compiling WASM only, not JavaScript `eval`.

## Security model

* **Secrets only in the service worker.** The vault key and decrypted keys exist only in the worker's memory. The UI
  receives addresses, balances, leaf counts and the *encrypted* backup blob, nothing more. Only the encrypted vault is
  written to `chrome.storage.local` (prefix `core:`). Extension metadata (labels, settings, activity) uses `ext:`.
* **Fail-closed locking.** Locking clears the core, pending reviews and the timer. If the browser suspends the service
  worker, in-memory secrets are gone and the wallet is locked. That's deliberate. While the popup or setup tab is open,
  its status polling keeps the worker alive, but polling never resets the idle timer. Only clicks and key presses do.
* **Validated messaging.** Every message must come from this extension's own popup or onboarding page (`sender.id`,
  `sender.origin`, page URL). It's checked against a strict per-type schema: known type, no extra keys, typed and
  length-bounded fields, address/amount/URL patterns, auto-lock values from a fixed set. Anything else gets `BAD_REQUEST`.
  Internal error details never reach the UI.
* **What you review is what gets signed.** `reviewSend` validates the address (EIP-55 checksum, no zero address), parses
  the amount exactly (no floats) and estimates the fee, then returns a random single-use `reviewId` bound to those exact
  parameters for 2 minutes. `send` accepts only that id. A new recipient needs an explicit "I've verified this address"
  tick. Self-sends and contract recipients are flagged too.
* **Backup is the only recovery, so it's mandatory.** Onboarding goes straight from creating the passphrase to the backup
  step. The worker refuses `send` and `executeRotation` until a backup is confirmed. Adding an account or rotating a
  key marks the backup out of date. Restoring over an existing wallet requires it to be unlocked and backed up first.
* **Passphrases.** At least 12 characters and a strength score of 3/4 or better, enforced in the worker, not just the UI.
  Unlock attempts back off exponentially after 3 failures.
* **Clipboard.** Copies are wiped after 30 s while the page is open, and sensitive copies are also wiped when the page
  closes. Without `clipboardRead` the wallet can't check whether you copied something else since, so it clears
  regardless. Addresses are not secret; this is hygiene.
* **No dApp connection in v1, by design.** There is no content script, no injected `window.ethereum`-style provider and
  no `web_accessible_resources`. Web pages can't detect, query or prompt the wallet, which removes the main phishing
  surface (malicious signature requests, look-alike approval prompts). A future provider should get its own
  per-origin permission model and signing review.
* **Testnet only.** This is unaudited testnet software. Get an external audit before it holds real value.

## Wiring in the real wallet-core

1. Add `packages/wallet-core` as a dependency of `apps/extension` (workspace link).
2. In `src/core/index.ts`, return the real core from `createWalletCore(deps)`, passing `deps.storage` (the
   `chrome.storage` adapter) and `deps.network()` (chain id, RPC and bundler URL from settings), and set `CORE_KIND = "real"`
   so balances, gas price and contract checks come from `RpcChain`.
3. Match or adapt these shapes (the mock defines what the UI expects):
   * `getLeafStatus(id)` → `{ used, total, warn }`
   * `buildAndSend(...)` → `{ userOpHash, txHash, leaf }`. If the core returns only a userOp hash, wait for the receipt
     (`eth_getUserOperationReceipt`) before recording activity, so explorer links point at a real transaction.
   * `planRotation(id)` → `{ used, total, remaining, recommended, summary }`; `executeRotation(id)` → `{ txHash }`
   * Throw `CoreError` codes (`BAD_PASSPHRASE`, `BAD_BACKUP`, `LOCKED`, `KEYS_EXHAUSTED` …) so the worker can map them to messages.
4. Recommended additions to the core: `estimate(params)` for exact UserOp gas (the worker otherwise uses a 330k gas limit
   from measured 252k–282k `actualGasUsed` × 1.2 gas price), account labels inside the vault (labels are extension
   metadata today and aren't in backups), and persisting the leaf reservation **before** signing (the mock already
   persists the counter first).
5. Use the core's KDF (Argon2id) for the vault and backup. If it's WASM, adjust the CSP as noted above.
6. Re-run `npm test` and `npm run e2e`, then do one real send through the bundler on Testnet 2.

## Screenshots

`docs/extension/` holds one screenshot per screen from the end-to-end run, plus `e2e-results.json`.
