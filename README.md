# PQ Wallet

**Post-Quantum ERC-4337 Browser Wallet & Smart Account for QMS Testnet 2**

PQ Wallet is a post-quantum-only ERC-4337 smart account and Manifest V3 browser wallet extension (Chrome & Edge) built for **QMS Testnet 2** (Chain ID `19480`). Every transaction is authorized exclusively by an **LMS hash-based signature** (RFC 8554 / NIST SP 800-208, `LMS_SHA256_M32_H10` + `LMOTS_SHA256_N32_W4`) with zero ECDSA owner keys — security rests purely on SHA-256.

---

## Key Features

- **Post-Quantum Smart Accounts (ERC-4337 v0.7):** Counterfactual deployment through `PQAccountV2.1` (`PQAccountFactory`) with canonical EntryPoint v0.7 and on-chain LMS-SHA256 signature verification well below the 500k ERC-7562 verification gas cap.
- **One-Time-Key Safety & Automated Key Rotation:** Crash-safe leaf reservation prevents one-time signature reuse; foreign-signer detection pauses ordinary sends if another device or install uses a key slot; delayed key rotation protects against key compromise.
- **On-Chain Daily Spending Limit:** Enforced directly in the smart account contract with a **10 QMS** default daily limit for new accounts (immediate lowering, 48-hour security delay for increases).
- **dApp & WalletConnect v2 Support:** Connect to Web3 dApps via injected EIP-1193 provider or WalletConnect v2 pairing with human-readable ERC-20 approve/transfer decoding and full address verification.
- **Rich Activity History:** Automatically classifies and displays `Sent`, `Received`, `Swap`, `Liquidity Added`, `Liquidity Removed`, `Approval`, `Transfer`, `Contract Interaction`, and `Daily Limit` activity from calldata and receipt logs.
- **Encrypted Local Vault & Recovery Backup:** Argon2id (64 MiB) + AES-256-GCM vault with mandatory encrypted backup file and 12-word recovery phrase, auto-lock idle timer, and per-account multi-wallet management.
- **Live Public Bundler:** Runs Pimlico Alto 0.0.21 behind a hardened JSON-RPC proxy at `https://qms-pq-bundler.onrender.com` (strict 7-method allowlist, per-IP rate limiting, 64 KB body cap, no debug or metrics exposure).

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
| `docs/` | Protocol specifications, PQAccountV2 security architecture, and gas benchmark notes |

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

Load the compiled extension in Chrome or Edge:

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `apps/extension/dist`.

For detailed extension architecture, end-to-end tests, and service-worker reload tips, see [`apps/extension/README.md`](apps/extension/README.md).

### 3. Build & Test Smart Contracts

```bash
forge build
forge test
```

### 4. Bundler Tests

```bash
cd bundler/public
npm test
```

---

## Live Contracts on QMS Testnet 2 (Chain ID 19480)

All contracts are verified on [QMS Testnet Explorer](https://testnet.qmsscan.io). Full deployment records live in `deployments/qms-testnet.json`.

| Contract | Address |
| --- | --- |
| EntryPoint v0.7 (canonical) | [`0x0000000071727De22E5E9d8BAf0edAc6f37da032`](https://testnet.qmsscan.io/address/0x0000000071727De22E5E9d8BAf0edAc6f37da032) |
| PQAccountV2.1 Factory (recommended) | [`0xE20D32B19767642988a5994EC2c72aC6C98d5D8a`](https://testnet.qmsscan.io/address/0xE20D32B19767642988a5994EC2c72aC6C98d5D8a) |
| LMSVerifierHarness | [`0x935f540305094f125078bc0d2dbf5681e67b0eda`](https://testnet.qmsscan.io/address/0x935f540305094f125078bc0d2dbf5681e67b0eda) |

> **Version note:** Always create accounts with the **PQAccountV2.1** factory (`0xE20D32B19767642988a5994EC2c72aC6C98d5D8a`). Earlier V1 and V2.0 factories are deprecated; migrate any remaining funds to a V2.1 account.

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
| `validateUserOp` on QMS Testnet 2 | 135,834 | Well below 500,000 ERC-7562 cap (300k bundler cap) |
| Verifier worst case (any signature) | 286,155 | Under 300k bundler verification limit |
| Live UserOperation (existing account) | ~252k–274k | Full transaction gas including 2.5 KB signature calldata |

---

## Security Model & Notes

- **No ECDSA Owner:** Account authorization relies exclusively on RFC 8554 LMS-SHA256 signatures.
- **Strict Leaf Discipline:** Every leaf index is reserved and persisted before signing; the smart account enforces the leaf index as the ERC-4337 nonce key so a leaf can never be replayed on chain.
- **Foreign-Signer Protection:** If a key slot is observed used on chain by a transaction the local wallet did not sign, ordinary sends are automatically paused until reviewed, while emergency key rotation remains available.
- **Delayed Key Rotation:** Unrecognized key-rotation proposals trigger prominent security alerts and can be cancelled on chain before activation.
- **Public Bundler Availability:** The default hosted bundler (`https://qms-pq-bundler.onrender.com`) runs on Render's free tier and sleeps after 15 minutes of inactivity (~30–60 s cold start on the first request after idle); the wallet automatically retries during wake-up, and custom bundler/RPC endpoints can be configured under **Settings → Advanced Settings**.
- **Testnet Software:** Designed for **QMS Testnet 2**. Treat a compromised signing key as an immediate cue to move assets to a fresh account and rotate keys. Full threat model and residual risks are documented in `docs/pqaccount-v2.md` and `apps/extension/README.md`.

---

## License

This project is licensed under the [MIT License](LICENSE).
