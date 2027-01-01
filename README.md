# PQ Wallet

**Post-Quantum ERC-4337 Browser Wallet & Smart Account for QMS Testnet 2**

Current extension version: **v1.3.0**. The published download is still **[v1.2.1](https://github.com/Arafat128/qms-pq-account/releases/tag/v1.2.1)** until the v1.3.0 release is published. Website: [qms-pq-wallet.vercel.app](https://qms-pq-wallet.vercel.app).

**Update to v1.2.1 before rotating keys.**

PQ Wallet is a post-quantum-only ERC-4337 smart account and Manifest V3 browser wallet extension (Chrome & Edge) built for **QMS Testnet 2** (Chain ID `19480`). Every transaction is authorized exclusively by an **LMS hash-based signature** (RFC 8554 / NIST SP 800-208, `LMS_SHA256_M32_H10` + `LMOTS_SHA256_N32_W4`) with zero ECDSA owner keys — security rests purely on SHA-256.

---

## Key Features

- **Post-Quantum Smart Accounts (ERC-4337 v0.7):** Counterfactual deployment through the live `PQAccountV2.4` factory, with existing `PQAccountV2.2` accounts still working, canonical EntryPoint v0.7, and on-chain LMS-SHA256 signature verification well below the 500k ERC-7562 verification gas cap.
- **One-Time-Key Safety & Automated Key Rotation:** Crash-safe leaf reservation prevents one-time signature reuse; foreign-signer detection pauses ordinary sends if another device or install uses a key slot; delayed key rotation protects against key compromise.
- **On-Chain Daily Spending Limit:** Enforced directly in the smart account contract with a **10 QMS** default daily limit for new accounts (immediate lowering, 48-hour security delay for increases). Account source v2.4 also enforces configurable per-token ERC-20 daily caps on `transfer`, `transferFrom`, `approve` and `increaseAllowance` (default 0 until the owner sets a cap). New accounts use the live PQAccountV2.4 factory and its per-token caps. Existing PQAccountV2.2 accounts keep working and cap native QMS only; sends to allowlisted targets and NFT transfers are not capped.
- **dApp & WalletConnect v2 Support:** Connect to Web3 dApps via injected EIP-1193 provider or WalletConnect v2 pairing with human-readable ERC-20 approve/transfer decoding and full address verification.
- **Token Swaps on QWAP:** Use **Swap** on Home to exchange WQMS, USDC, USDT, WETH and WBTC. The wallet picks the better of the direct route and the route through WQMS, with 0.5% default slippage (also 0.1% and 1%). When needed, it approves the exact amount before swapping. The review shows the minimum you will receive. Native QMS must be wrapped to WQMS first.
- **Reliable, Readable Balances:** Cached balances appear immediately while updating. Failed requests are retried, with loading and error states and a **Retry** button. Home shows up to six decimal places, and hovering shows the full value.
- **Open in Tab:** The popup header opens the wallet in a separate browser tab.
- **Rich Activity History:** Automatically classifies and displays `Sent`, `Received`, `Swap`, `Liquidity Added`, `Liquidity Removed`, `Approval`, `Transfer`, `Contract Interaction`, and `Daily Limit` activity from calldata and receipt logs.
- **Encrypted Local Vault & Recovery Backup:** Argon2id (64 MiB) + AES-256-GCM vault with mandatory encrypted backup file and 12-word recovery phrase, auto-lock idle timer, and per-account multi-wallet management.
- **Live Public Bundler:** Runs Pimlico Alto 0.0.21 behind a hardened JSON-RPC proxy at `https://qms-pq-bundler.onrender.com` (strict 7-method allowlist, per-IP rate limiting, 64 KB body cap, no debug or metrics exposure). Alto itself always binds to `127.0.0.1` only; see **Bundler exposure** under Security Model & Notes.

---

## Repository Layout

| Path | Description |
| --- | --- |
| `src/` | Solidity smart contracts: `PQAccountV2`, `PQAccountFactory`, gas-optimized `LMSVerifier.sol`, reference verifier, and EntryPoint v0.7 integration |
| `test/` | Foundry contract test suite (differential verifier tests, ERC-4337 flows, key rotation, daily limit, and FFI signing tests) |
| `packages/wallet-core/` | Core TypeScript library: RFC 8554 LMS keygen/signer, Argon2id encrypted vault, leaf ledger, UserOperation builder, and chain readers |
| `apps/extension/` | Manifest V3 browser wallet extension (Vite + React + TypeScript) for Chrome and Edge |
| `bundler/` | Pimlico Alto configuration and hardened public RPC proxy (`bundler/public/proxy.mjs`, `render.yaml`) |
| `deployments/` | Verified QMS Testnet 2 contract addresses, canonical EntryPoint compiler input, and live transaction records |
| `web/` | Public PQ Wallet website and user documentation |
| `docs/` | User guide, protocol specifications, PQAccountV2 security architecture, and gas benchmark notes |

---

## Install PQ Wallet

PQ Wallet is distributed through [GitHub Releases](https://github.com/Arafat128/qms-pq-account/releases/tag/v1.2.1) as an unpacked extension.

1. Download [pq-wallet-extension-v1.2.1.zip](https://github.com/Arafat128/qms-pq-account/releases/download/v1.2.1/pq-wallet-extension-v1.2.1.zip) from the [PQ Wallet v1.2.1 release](https://github.com/Arafat128/qms-pq-account/releases/tag/v1.2.1) and extract it to a folder you will keep.
2. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the extracted folder containing `manifest.json`.
5. Create or restore your wallet. To update an existing installation, back up your wallet first, replace the files in the same extension folder with the new release, and click **Reload** on the extension's card. Don't remove the extension, because removing it deletes its local browser data.

See [Using PQ Wallet v1.2.1](docs/using-pq-wallet.md) for swap instructions, limitations, balance display and release fixes. Update to v1.2.1 before rotating keys.

---

## Quick Start

### Prerequisites

- **Node.js 20+** and **npm**
- **Foundry** (`forge`) for building and testing Solidity contracts
- **Chrome** or **Microsoft Edge** to load the unpacked browser extension

### 1. Build & Test Core Library

```bash
cd packages/wallet-core
npm install
npm run types
npm test
```

### 2. Build & Load the Browser Extension

```bash
cd apps/extension
npm install
npm test
npm run build
```

To load a build from source in Chrome or Edge:

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `apps/extension/dist`.

For detailed extension architecture, end-to-end tests, and service-worker reload tips, see [`apps/extension/README.md`](apps/extension/README.md).

### 3. Build & Test Smart Contracts

```bash
forge build
forge test                        # default profile: ffi disabled
FOUNDRY_PROFILE=ffi forge test    # full suite, including tests that sign through the TypeScript LMS signer
```

Most contract tests sign with the real TypeScript LMS signer through `vm.ffi`, which lets tests run local commands. FFI is therefore **off in the default profile** and enabled only in the opt-in `ffi` profile. Run `FOUNDRY_PROFILE=ffi forge test` only on code you trust, in an isolated runner that holds no wallet keys or deployment credentials.

### 4. Bundler Tests

```bash
cd bundler
npm test
```

---

## Live Contracts on QMS Testnet 2 (Chain ID 19480)

All contracts are verified on [QMS Testnet Explorer](https://testnet.qmsscan.io). Full deployment records live in `deployments/qms-testnet.json`.

| Contract | Address |
| --- | --- |
| EntryPoint v0.7 (canonical) | [`0x0000000071727De22E5E9d8BAf0edAc6f37da032`](https://testnet.qmsscan.io/address/0x0000000071727De22E5E9d8BAf0edAc6f37da032) |
| PQAccountV2.2 Factory (live) | [`0xc0e3F6e65979466694C74e10A09019a3279ded21`](https://testnet.qmsscan.io/address/0xc0e3F6e65979466694C74e10A09019a3279ded21) |
| PQAccountV2.4 Factory (live) | [`0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0a`](https://testnet.qmsscan.io/address/0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0a) |
| LMSVerifierHarness | [`0x935f540305094f125078bc0d2dbf5681e67b0eda`](https://testnet.qmsscan.io/address/0x935f540305094f125078bc0d2dbf5681e67b0eda) |

| Account version | Status | Factory |
| --- | --- | --- |
| v2.2 | Live | [`0xc0e3F6e65979466694C74e10A09019a3279ded21`](https://testnet.qmsscan.io/address/0xc0e3F6e65979466694C74e10A09019a3279ded21) |
| v2.4 | Live | [`0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0a`](https://testnet.qmsscan.io/address/0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0a) |

Existing v2.2 accounts keep their addresses and history, and they keep working. New accounts use the live v2.4 factory. The guided move from a v2.2 account to a v2.4 account is available in the wallet. Every transfer needs the owner's post-quantum signature.

---

## Architecture & Gas Benchmarks

### Cryptographic Parameters

- **Tree & OTS:** `LMS_SHA256_M32_H10` (1,024 one-time leaves per key) + `LMOTS_SHA256_N32_W4` (67 hash chains of length 15, `n = m = 32` bytes).
- **Signature size:** 2,508 bytes (`q | lmotsType | C | y[67] | lmsType | path[10]`).
- **Public key:** 16-byte identifier `I` + 32-byte Merkle root.
- **Randomizer grinding:** Optional LMOTS randomizer grinding reduces verifier hash-chain work without weakening security.

### Measured Gas Performance (QMS Testnet 2)

| Benchmark | Execution Gas | Notes |
| --- | ---: | --- |
| Reference LMS verifier (baseline) | 404,521 | Mean execution gas (256-iter grinding) |
| Optimized `LMSVerifier.sol` (local Foundry) | 129,917 | Mean across 64 signatures |
| Optimized `LMSVerifier.sol` (QMS Testnet 2) | 130,443 | Live `eth_call` mean across 8 signatures |
| `validateUserOp` on QMS Testnet 2 | 145,447 | V2 mean; under the 500,000 verification gas ceiling. The public bundler cannot run ERC-7562 tracing. |
| Verifier worst case (any signature) | 286,155 | Under 300k bundler verification limit |
| Live UserOperation (existing account) | ~252k–274k | Full transaction gas including 2.5 KB signature calldata |

---

## Security Model & Notes

- **No ECDSA Owner:** Account authorization relies exclusively on RFC 8554 LMS-SHA256 signatures.
- **Strict Leaf Discipline:** Every leaf index is reserved and persisted before signing; the smart account enforces the leaf index as the ERC-4337 nonce key so a leaf can never be replayed on chain.
- **Foreign-Signer Protection:** If a key slot is observed used on chain by a transaction the local wallet did not sign, ordinary sends are automatically paused until reviewed, while emergency key rotation remains available.
- **Delayed Key Rotation:** Unrecognized key-rotation proposals trigger prominent security alerts and can be cancelled on chain before activation.
- **Public Bundler Availability:** The default hosted bundler (`https://qms-pq-bundler.onrender.com`) runs on Render's free tier and sleeps after 15 minutes of inactivity (~30–60 s cold start on the first request after idle); the wallet automatically retries during wake-up, and custom bundler/RPC endpoints can be configured under **Settings → Advanced Settings**.
- **Bundler Exposure:** Alto 0.0.21 runs with `safe-mode: false` because the public QMS RPC does not offer `debug_traceCall`. Simulation and gas checks still run, but they do not replace ERC-7562 validation tracing. Alto is therefore always started through `bundler/loopback.mjs`, which binds it to `127.0.0.1` only. The hosted endpoint exposes only the hardened proxy (`bundler/public/proxy.mjs`), which forwards to Alto over loopback. Never expose Alto's own port directly, and do not run it as a public shared-mempool bundler until tracing and safe mode are enabled and verified.
- **Bundler rollout:** Move the Render bundler to `main` only after v1.2.1 is released and installed. Testers must update to v1.2.1 before rotating keys.
- **Local Demo Signer:** The optional local demo signer service (`signer/service/`) is testnet-only and binds to `127.0.0.1`. Build the demo UI with `VITE_ENABLE_DEMO=1` in `web/`; the public website build leaves it out. Sending requires a per-session token issued to the served page, an explicit confirmation tied to the chain, recipient, and amount, at most 5 send requests per minute, a 0.01 QMS per-transfer cap, and a 0.05 QMS cumulative cap per service session. It is a demo, not a production signer. Live LMS key directories are created mode `0700` with `key.json` and `tree.bin` mode `0600`. Set `LMS_KEYSTORE_PASSPHRASE` (12+ characters) to encrypt the LMS seed at rest; without it the seed remains hex in `key.json` and file permissions are the only protection. Test-only fixture keys stay plaintext so Foundry FFI signing keeps working.
- **Testnet Software:** Designed for **QMS Testnet 2**. Treat a compromised signing key as an immediate cue to move assets to a fresh account and rotate keys. Full threat model and residual risks are documented in `docs/pqaccount-v2.md` and `apps/extension/README.md`.

---

## License

This project is licensed under the [MIT License](LICENSE).
