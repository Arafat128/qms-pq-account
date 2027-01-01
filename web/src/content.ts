export const GITHUB = "https://github.com/Arafat128/qms-pq-account";
export const RELEASE_ZIP = "https://github.com/Arafat128/qms-pq-account/releases/download/v1.2.1/pq-wallet-extension-v1.2.1.zip";
export const RELEASE = "https://github.com/Arafat128/qms-pq-account/releases/tag/v1.2.1";
export const LICENSE = "https://github.com/Arafat128/qms-pq-account/blob/main/LICENSE";
export const ISSUES = "https://github.com/Arafat128/qms-pq-account/issues";
export const BUNDLER = "https://qms-pq-bundler.onrender.com";
export const EXPLORER = "https://testnet.qmsscan.io";
export const TELEGRAM = "https://t.me/qmspqwallet";
export const TELEGRAM_CHAT = "https://t.me/qmspqwallet_chat";

export const CONTRACTS = [
  {
    name: "EntryPoint v0.7",
    sub: "Canonical ERC-4337 entry point · QMS Testnet 2 (Chain ID 19480)",
    value: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    href: `${EXPLORER}/address/0x0000000071727De22E5E9d8BAf0edAc6f37da032`,
  },
  {
    name: "PQAccountV2.2 Factory",
    sub: "Live factory for existing v2.2 accounts",
    value: "0xc0e3F6e65979466694C74e10A09019a3279ded21",
    href: `${EXPLORER}/address/0xc0e3F6e65979466694C74e10A09019a3279ded21`,
  },
  {
    name: "PQAccountV2.4 Factory",
    sub: "Live factory for new v2.4 accounts and the guided move",
    value: "0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0a",
    href: `${EXPLORER}/address/0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0a`,
  },
  {
    name: "LMSVerifierHarness",
    sub: "Benchmark harness for the LMS verifier; accounts use the LMSVerifier library",
    value: "0x935f540305094f125078bc0d2dbf5681e67b0eda",
    href: `${EXPLORER}/address/0x935f540305094f125078bc0d2dbf5681e67b0eda`,
  },
  {
    name: "Public ERC-4337 Bundler",
    sub: "UserOperation JSON-RPC endpoint",
    value: BUNDLER,
    href: BUNDLER,
  },
] as const;

export const EIP6963_SNIPPET = `window.addEventListener("eip6963:announceProvider", (event) => {
  const { info, provider } = event.detail;
  if (info.name.toLowerCase().includes("pq wallet")) {
    provider.request({ method: "eth_requestAccounts" }).then((accounts) => {
      console.log("Connected PQ Smart Account:", accounts[0]);
    });
  }
});

// Trigger installed EIP-6963 wallets to announce themselves
window.dispatchEvent(new Event("eip6963:requestProvider"));`;

export const FAQS = [
  {
    q: "How do I swap tokens in PQ Wallet?",
    a: "Click Swap on Home and choose two of the five built-in tokens: WQMS, USDC, USDT, WETH and WBTC. The wallet compares the direct QWAP route with the route through WQMS and picks the higher output. Default slippage is 0.5%, and you can also choose 0.1% or 1%. Before you sign, the review shows the minimum you will receive. If needed, the wallet approves the exact amount and then sends the swap.",
  },
  {
    q: "Can I swap native QMS or custom tokens?",
    a: "No. The in-wallet swap supports only WQMS, USDC, USDT, WETH and WBTC on QMS Testnet 2. Wrap native QMS into WQMS before swapping it. Custom tokens are not supported by the swap screen.",
  },
  {
    q: "What happens if my balance fails to load?",
    a: "PQ Wallet shows your last cached balance immediately while it updates, or a loading indicator if no cached balance exists. It retries temporary network errors automatically. If loading still fails, select Retry. Locking the wallet clears cached balances.",
  },
  {
    q: "Why are my balances shortened, and how do I see the full amount?",
    a: "Home shows up to six decimal places. Hover over a balance to see the full value. Send, Max and swap screens use exact amounts.",
  },
  {
    q: "How do I install PQ Wallet and open it in a browser tab?",
    a: "Download pq-wallet-extension-v1.2.1.zip from GitHub Releases, extract it, and load the extracted folder with Developer Mode enabled in Chrome or Edge Extensions. Click Open in tab in the wallet popup header to open the wallet in a separate browser tab. Update to v1.2.1 before rotating keys.",
  },
  {
    q: "Why does PQ Wallet use LMS signatures instead of ECDSA?",
    a: "Standard Ethereum wallets rely on secp256k1 ECDSA, which a sufficiently powerful quantum computer could break using Shor's algorithm. PQ Wallet replaces ECDSA owner keys entirely with stateful Leighton-Micali Signatures (LMS, RFC 8554 / NIST SP 800-208), whose security depends solely on SHA-256 hash resistance.",
  },
  {
    q: "How does stateful LMS key backup and recovery work?",
    a: "Because each LMS leaf index can only be used once, safely restoring a wallet requires both your encrypted backup and knowing which leaf indices were already spent. PQ Wallet requires an encrypted backup, tracks used leaves on-chain and locally with crash-safe reservation, and checks on-chain leaf use when a wallet is restored.",
  },
  {
    q: "How does ERC-4337 account abstraction work on QMS Testnet 2?",
    a: "Instead of an EOA, your wallet is a smart contract (PQAccountV2.2) deployed counterfactually via our factory. When you approve a transaction, the extension signs an ERC-4337 UserOperation with LMS and sends it to the public bundler, which submits it to canonical EntryPoint v0.7. PQAccountV2.2 then verifies the signature on-chain.",
  },
  {
    q: "Which dApps can connect to PQ Wallet?",
    a: "Any web3 dApp that supports EIP-6963 multi-wallet discovery (including wagmi, RainbowKit, and Web3Modal apps), standard EIP-1193 injected providers, or WalletConnect v2 can connect directly to PQ Wallet on QMS Testnet 2 (Chain ID 19480).",
  },
  {
    q: "Is PQ Wallet open source and non-custodial?",
    a: "Yes. All smart contracts, verifier code, and the browser extension are open source under the MIT License. Private keys are generated and encrypted locally in your browser using Argon2id + AES-256-GCM and are never transmitted to any server.",
  },
  {
    q: "How do I report issues or join the PQ Wallet community?",
    a: "Follow announcements in the PQ Wallet Telegram Channel, ask questions in the Community Chat, or file technical bug reports and feature requests on GitHub Issues.",
  },
] as const;

export const STAGES = [
  {
    pill: "STAGE 01 · LMS MERKLE SIGNING",
    kicker: "STAGE 01 / 04 · BROWSER EXTENSION & DAPP",
    title: "LMS Merkle Tree Signing (EIP-6963)",
    desc: "The extension reserves the next unused one-time LMS leaf, computes the EntryPoint UserOperation hash with keccak-256, and signs that hash with LMS, which uses SHA-256. The leaf-to-root Merkle path is built locally.",
    l1: "Signature Scheme",
    v1: "LMS_SHA256_M32_H10",
    l2: "dApp Discovery",
    v2: "EIP-6963 / WC v2",
    l3: "Leaf Protection",
    v3: "Crash-Safe 1-Time",
  },
  {
    pill: "STAGE 02 · ERC-4337 BUNDLER RELAY",
    kicker: "STAGE 02 / 04 · PUBLIC BUNDLER",
    title: "UserOperation Bundler Relay",
    desc: "The signed UserOperation travels over JSON-RPC to the hardened public bundler, which simulates validation rules and batches operations for QMS Testnet 2.",
    l1: "Bundler RPC",
    v1: "qms-pq-bundler.onrender.com",
    l2: "Method",
    v2: "eth_sendUserOperation",
    l3: "Protection",
    v3: "Allowlist + Rate Limit",
  },
  {
    pill: "STAGE 03 · ENTRYPOINT V0.7 GATEWAY",
    kicker: "STAGE 03 / 04 · CANONICAL ENTRYPOINT",
    title: "EntryPoint v0.7 Validation Gateway",
    desc: "Canonical EntryPoint v0.7 receives the bundle on-chain, invokes validateUserOp on your PQ smart account, and handles gas accounting and execution routing.",
    l1: "Contract",
    v1: "0x0000...7da032",
    l2: "Standard",
    v2: "ERC-4337 v0.7",
    l3: "Execution",
    v3: "handleOps()",
  },
  {
    pill: "STAGE 04 · ON-CHAIN LMS FINALITY",
    kicker: "STAGE 04 / 04 · QMS TESTNET 2",
    title: "PQAccountV2.2 + LMSVerifier",
    desc: "PQAccountV2.2 verifies the LMS signature on-chain with its LMSVerifier library, enforces daily spending limits, and executes the call. Average validation was measured at 145,447 gas.",
    l1: "Verifier",
    v1: "LMSVerifier",
    l2: "Validation Gas",
    v2: "145,447 gas",
    l3: "Network",
    v3: "QMS Testnet 2 (19480)",
  },
] as const;
