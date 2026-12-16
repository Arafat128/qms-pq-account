import { toChecksumAddress } from "../shared/validate";
import { CoreError, type AccountInfo, type GasEstimate, type Hex, type LeafStatus, type RotationPlan, type RotationResult, type SendParams, type SendResult, type StorageAdapter, type WalletCore } from "./types";

export const VAULT_KEY = "vault";
export const BACKUP_FORMAT = "qms-pq-wallet-backup";
const KDF_ITERATIONS = 310_000;
const TOTAL_LEAVES = 1024;
const WARN_REMAINING = 102;
const MAX_ACCOUNTS = 20;

interface VaultAccount { id: string; label: string; address: Hex; used: number; total: number; epoch: number }
interface VaultData { v: 1; accounts: VaultAccount[] }
interface Sealed { v: 1; kdf: "PBKDF2-SHA256"; iterations: number; salt: string; iv: string; ct: string }

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
const randomHash = () => ("0x" + hex(random(32))) as Hex;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function deriveKey(pass: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", enc.encode(pass), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function seal(data: VaultData, key: CryptoKey, salt: Uint8Array): Promise<Sealed> {
  const iv = random(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(data))));
  return { v: 1, kdf: "PBKDF2-SHA256", iterations: KDF_ITERATIONS, salt: b64(salt), iv: b64(iv), ct: b64(ct) };
}

async function open(sealed: Sealed, key: CryptoKey): Promise<VaultData> {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(sealed.iv) }, key, unb64(sealed.ct));
  const data = JSON.parse(dec.decode(pt)) as VaultData;
  if (data.v !== 1 || !Array.isArray(data.accounts)) throw new Error("bad vault");
  return data;
}

function isSealed(x: unknown): x is Sealed {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return o.v === 1 && o.kdf === "PBKDF2-SHA256" && typeof o.iterations === "number" && o.iterations >= 100_000 && o.iterations <= 5_000_000
    && typeof o.salt === "string" && typeof o.iv === "string" && typeof o.ct === "string";
}

function newAccount(label: string): VaultAccount {
  return { id: hex(random(8)), label, address: toChecksumAddress("0x" + hex(random(20))), used: 0, total: TOTAL_LEAVES, epoch: 0 };
}

class MockLedger {
  private spent = new Map<string, bigint>();
  balanceOf(address: string) { return 1_250_000_000_000_000_000n - (this.spent.get(address.toLowerCase()) ?? 0n); }
  debit(address: string, wei: bigint) { const k = address.toLowerCase(); this.spent.set(k, (this.spent.get(k) ?? 0n) + wei); }
}
export const mockLedger = new MockLedger();

/** Stand-in for packages/wallet-core with the same interface. Not a real signer: hashes are random. */
export class MockWalletCore implements WalletCore {
  private key: CryptoKey | null = null;
  private salt: Uint8Array<ArrayBuffer> | null = null;
  private data: VaultData | null = null;

  constructor(private readonly storage: StorageAdapter) {}

  private unlocked(): VaultData {
    if (!this.data) throw new CoreError("LOCKED");
    return this.data;
  }
  private account(id: string): VaultAccount {
    const a = this.unlocked().accounts.find((x) => x.id === id);
    if (!a) throw new CoreError("UNKNOWN_ACCOUNT");
    return a;
  }
  private async persist() {
    if (!this.key || !this.salt || !this.data) throw new CoreError("LOCKED");
    await this.storage.set(VAULT_KEY, await seal(this.data, this.key, this.salt));
  }

  async createVault(pass: string) {
    if (await this.storage.get(VAULT_KEY)) throw new CoreError("VAULT_EXISTS");
    this.salt = random(16);
    this.key = await deriveKey(pass, this.salt, KDF_ITERATIONS);
    this.data = { v: 1, accounts: [newAccount("Account 1")] };
    await this.persist();
  }

  async unlock(pass: string) {
    const sealed = await this.storage.get<unknown>(VAULT_KEY);
    if (!isSealed(sealed)) throw new CoreError("NO_VAULT");
    const salt = unb64(sealed.salt);
    const key = await deriveKey(pass, salt, sealed.iterations);
    try {
      this.data = await open(sealed, key);
    } catch {
      throw new CoreError("BAD_PASSPHRASE");
    }
    this.key = key;
    this.salt = salt;
  }

  lock() { this.key = null; this.salt = null; this.data = null; }
  isLocked() { return this.data === null; }

  async listAccounts(): Promise<AccountInfo[]> { return this.unlocked().accounts.map(({ id, label }) => ({ id, label })); }

  async createAccount(label: string): Promise<AccountInfo> {
    const data = this.unlocked();
    if (data.accounts.length >= MAX_ACCOUNTS) throw new CoreError("TOO_MANY_ACCOUNTS");
    const a = newAccount(label);
    data.accounts.push(a);
    await this.persist();
    return { id: a.id, label: a.label };
  }

  async getAddress(id: string) { return this.account(id).address; }

  async getLeafStatus(id: string): Promise<LeafStatus> {
    const a = this.account(id);
    return { used: a.used, total: a.total, warn: a.total - a.used <= WARN_REMAINING };
  }

  async estimate(params: SendParams): Promise<GasEstimate> {
    const gasLimit = 330_000n + BigInt(Math.floor(Math.max(0, params.data.length - 2) / 2)) * 16n;
    const maxFeePerGasWei = 1_200_000_000n;
    return { gasLimit, maxFeePerGasWei, feeWei: gasLimit * maxFeePerGasWei };
  }

  async buildAndSend(params: SendParams): Promise<SendResult> {
    const a = this.account(params.accountId);
    if (a.used >= a.total) throw new CoreError("KEYS_EXHAUSTED");
    const leaf = a.used;
    a.used += 1;
    await this.persist();
    await sleep(900);
    mockLedger.debit(a.address, params.valueWei + 280_000n * 1_000_000_000n);
    return { userOpHash: randomHash(), txHash: randomHash(), leaf };
  }

  async exportBackup(pass: string): Promise<string> {
    const data = this.unlocked();
    const salt = random(16);
    const sealed = await seal(data, await deriveKey(pass, salt, KDF_ITERATIONS), salt);
    return JSON.stringify({ format: BACKUP_FORMAT, version: 1, createdAt: new Date().toISOString(), ...sealed });
  }

  async importBackup(blob: string, pass: string) {
    let parsed: unknown;
    try { parsed = JSON.parse(blob); } catch { throw new CoreError("BAD_BACKUP"); }
    if (typeof parsed !== "object" || parsed === null || (parsed as { format?: unknown }).format !== BACKUP_FORMAT || !isSealed(parsed)) throw new CoreError("BAD_BACKUP");
    let data: VaultData;
    try {
      data = await open(parsed, await deriveKey(pass, unb64(parsed.salt), parsed.iterations));
    } catch {
      throw new CoreError("BAD_BACKUP");
    }
    this.salt = random(16);
    this.key = await deriveKey(pass, this.salt, KDF_ITERATIONS);
    this.data = data;
    await this.persist();
  }

  async planRotation(id: string): Promise<RotationPlan> {
    const a = this.account(id);
    const remaining = a.total - a.used;
    return {
      accountId: id, used: a.used, total: a.total, remaining, recommended: remaining <= WARN_REMAINING,
      summary: "Generates a fresh 1,024-signature LMS key, then signs one final operation with the current key that points the account at the new public key.",
    };
  }

  async executeRotation(id: string): Promise<RotationResult> {
    const a = this.account(id);
    if (a.used >= a.total) throw new CoreError("KEYS_EXHAUSTED");
    a.used += 1;
    await this.persist();
    await sleep(1200);
    a.used = 0;
    a.epoch += 1;
    await this.persist();
    return { accountId: id, txHash: randomHash() };
  }
}
