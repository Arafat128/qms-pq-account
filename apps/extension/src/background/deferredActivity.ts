// Write-only journal for activity completed while the wallet is locked.
// Only the public key is kept during a send; the private key is sealed in the vault.
export interface DeferredKeys { privateKey: JsonWebKey; publicKey: JsonWebKey }
export interface SealedDeferred { ephemeral: JsonWebKey; iv: number[]; data: number[] }
const curve = { name: "ECDH", namedCurve: "P-256" } as const;

export async function createDeferredKeys(): Promise<DeferredKeys> {
  const pair = await crypto.subtle.generateKey(curve, true, ["deriveBits"]);
  return {
    privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey),
    publicKey: await crypto.subtle.exportKey("jwk", pair.publicKey),
  };
}

async function derive(priv: CryptoKey, pub: JsonWebKey): Promise<CryptoKey> {
  const other = await crypto.subtle.importKey("jwk", pub, curve, false, []);
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: other }, priv, 256);
  const material = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode("qms-deferred-activity-v1") },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

export async function sealDeferred(publicKey: JsonWebKey, value: unknown): Promise<SealedDeferred> {
  const ephemeral = await crypto.subtle.generateKey(curve, true, ["deriveBits"]);
  const key = await derive(ephemeral.privateKey, publicKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(value)));
  return { ephemeral: await crypto.subtle.exportKey("jwk", ephemeral.publicKey), iv: Array.from(iv), data: Array.from(new Uint8Array(data)) };
}

export async function openDeferred<T>(privateKey: JsonWebKey, sealed: SealedDeferred): Promise<T> {
  const priv = await crypto.subtle.importKey("jwk", privateKey, curve, false, ["deriveBits"]);
  const key = await derive(priv, sealed.ephemeral);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: new Uint8Array(sealed.iv) }, key, new Uint8Array(sealed.data),
  );
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}
