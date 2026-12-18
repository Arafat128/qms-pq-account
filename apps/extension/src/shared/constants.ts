export const CHAIN_ID = 19480;
export const CHAIN_ID_HEX = "0x4c18";
export const NETWORK_NAME = "QMS Testnet 2";
export const TICKER = "QMS";
export const DEFAULT_RPC_URL = "https://rpc.testnet.qms.finance";
export const DEFAULT_BUNDLER_URL = "https://qms-pq-bundler.onrender.com";
export const EXPLORER_URL = "https://testnet.qmsscan.io";
export const AUTO_LOCK_OPTIONS = [1, 5, 15, 30, 60] as const;
export const DEFAULT_AUTO_LOCK_MINUTES = 5;
export const CLIPBOARD_CLEAR_MS = 30_000;
export const REVIEW_TTL_MS = 120_000;
export const MIN_PASSPHRASE_LENGTH = 12;
export const MIN_PASSPHRASE_SCORE = 3;
/** Daily wallet password (unlock). Backups are protected by the 12-word recovery phrase instead. */
export const MIN_PASSWORD_LENGTH = 8;
export const MIN_PASSWORD_SCORE = 2;
export const RECOVERY_WORDS = 12;
export const MAX_ACCOUNTS = 20;
export const GAS_LIMIT_FALLBACK = 330_000n;
export const txUrl = (hash: string) => `${EXPLORER_URL}/tx/${hash}`;
export const addressUrl = (address: string) => `${EXPLORER_URL}/address/${address}`;
export const DEFAULT_DAILY_LIMIT_QMS = "0.1";
export const MAX_DAILY_LIMIT_WEI = 1_000_000n * 10n ** 18n;

/** Runtime port name the background uses to stream Argon2id progress to an open page. */
export const KDF_PORT = "kdf-progress";
