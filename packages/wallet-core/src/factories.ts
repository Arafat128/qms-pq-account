import { getAddress, keccak256, type Address, type Hex } from "viem";
import { PQ_ACCOUNT_CREATION_CODE, PQ_ACCOUNT_CREATION_CODE_HASH, PQ_ACCOUNT_FACTORY } from "./deployment.ts";
import { PQ_ACCOUNT_V24_CREATION_CODE, PQ_ACCOUNT_V24_CREATION_CODE_HASH } from "./generated/pqaccount-v24-creation-code.ts";

export type AccountVersion = "2.2" | "2.4";

export interface KnownFactory {
  id: "v2_2" | "v2_4";
  version: AccountVersion;
  /** Null until that factory is deployed and pinned. */
  address: Address | null;
  creationCode: Hex;
  creationCodeHash: Hex;
}

const V22: KnownFactory = {
  id: "v2_2",
  version: "2.2",
  address: PQ_ACCOUNT_FACTORY,
  creationCode: PQ_ACCOUNT_CREATION_CODE,
  creationCodeHash: PQ_ACCOUNT_CREATION_CODE_HASH,
};

/**
 * PIN THE V2.4 FACTORY HERE after the reviewed testnet deploy.
 * Leave this null until that deploy is reviewed. Do not pin it in this change.
 */
export const PQ_ACCOUNT_V24_FACTORY: Address | null = null;

const V24: KnownFactory = {
  id: "v2_4",
  version: "2.4",
  address: PQ_ACCOUNT_V24_FACTORY,
  creationCode: PQ_ACCOUNT_V24_CREATION_CODE,
  creationCodeHash: PQ_ACCOUNT_V24_CREATION_CODE_HASH,
};

/** Live and upcoming factories. Existing vaults look accounts up by stored factory; only new accounts use the newest deployed one. */
export const KNOWN_FACTORIES: KnownFactory[] = [V22, V24];

const extra: KnownFactory[] = [];
const addressOverrides = new Map<AccountVersion, Address>();

function allFactories(): KnownFactory[] {
  return [...KNOWN_FACTORIES, ...extra].map((f) => {
    const over = addressOverrides.get(f.version);
    return over ? { ...f, address: getAddress(over) } : f;
  });
}

export function knownFactories(): KnownFactory[] {
  return allFactories();
}

export function factoryByAddress(address: string): KnownFactory | undefined {
  const want = getAddress(address);
  return allFactories().find((f) => f.address && getAddress(f.address) === want);
}

export function factoryByVersion(version: AccountVersion): KnownFactory {
  const matches = allFactories().filter((x) => x.version === version);
  const f = matches.find((x) => x.address) ?? matches[0];
  if (!f) throw new Error("unknown account version " + version);
  return f;
}

/** Newest factory that has a pinned address. Until v2.4 is deployed this is v2.2, so live new accounts keep working. */
export function newestDeployedFactory(): KnownFactory {
  const deployed = allFactories().filter((f) => f.address);
  if (!deployed.length) throw new Error("no deployed PQAccount factory is registered");
  return deployed[deployed.length - 1]!;
}

export function accountVersionOf(factory: string): AccountVersion {
  return factoryByAddress(factory)?.version ?? "2.2";
}

export function creationCodeForFactory(factory: string): { code: Hex; hash: Hex } {
  const f = factoryByAddress(factory);
  if (!f) throw new Error("account uses an unknown factory");
  if (keccak256(f.creationCode) !== f.creationCodeHash) throw new Error("embedded PQAccount creation code is corrupted");
  return { code: f.creationCode, hash: f.creationCodeHash };
}

/** Tests and the post-deploy pin: set the on-chain address of a registered factory. */
export function pinFactoryAddress(version: AccountVersion, address: Address | null): void {
  if (address === null) addressOverrides.delete(version);
  else {
    const pinned = getAddress(address);
    if (pinned === "0x0000000000000000000000000000000000000000") throw new Error("factory address cannot be the zero address");
    addressOverrides.set(version, pinned);
  }
}

/** C-02 tests: register a newer factory without dropping the live v2.2 pin. */
export function registerFactoryForTests(factory: KnownFactory): void {
  extra.push({ ...factory, address: factory.address ? getAddress(factory.address) : null });
}

export function resetFactoryRegistryForTests(): void {
  extra.length = 0;
  addressOverrides.clear();
}
