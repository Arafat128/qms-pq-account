// Pinned v2.4 factory: migration is enabled, and the local predictor matches the two on-chain samples.
import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { MemoryStorage } from "../src/storage.ts";
import { PQ_ACCOUNT_V24_FACTORY, assertEip55Checksum, newestDeployedFactory } from "../src/factories.ts";
import { predictAccountAddress } from "../src/userop.ts";
import { FakeNet } from "./helpers/fakenet.ts";
import { PASS, newWallet } from "./helpers/util.ts";

const FACTORY = getAddress("0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0a");

// Fixture inputs recovered from the owner's getAddress samples. Tests do not call the live RPC.
const SAMPLES = [
  {
    I: "0x11111111111111111111111111111111" as const,
    root: "0x2222222222222222222222222222222222222222222222222222222222222222" as const,
    dailyLimit: 10n ** 19n,
    salt: 0n,
    address: getAddress("0xE91B08171059dC4c08a6451b38d9eD114061515b"),
  },
  {
    I: "0x33333333333333333333333333333333" as const,
    root: "0x4444444444444444444444444444444444444444444444444444444444444444" as const,
    dailyLimit: 10n ** 19n,
    salt: 7n,
    address: getAddress("0xa7DAc428feFE4f420a35d7cEB456330eE4B25389"),
  },
];

describe("pinned v2.4 factory", () => {
  it("loads only when the pinned factory literal has its EIP-55 checksum", () => {
    expect(PQ_ACCOUNT_V24_FACTORY).toBe("0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0a");
    expect(assertEip55Checksum("0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0a")).toBe(FACTORY);
    expect(() => assertEip55Checksum("0x4deee645d7b3a2ba2d04b621a1e4f3006f1c0e0a")).toThrow(/EIP-55 checksum/);
    expect(() => assertEip55Checksum("0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0A")).toThrow(/EIP-55 checksum/);
  });

  it("enables migration and matches the two on-chain predictor samples", async () => {
    expect(PQ_ACCOUNT_V24_FACTORY).toBe(FACTORY);
    expect(newestDeployedFactory().address).toBe(FACTORY);
    expect(newestDeployedFactory().version).toBe("2.4");

    for (const sample of SAMPLES) {
      expect(predictAccountAddress(sample.I, sample.root, sample.dailyLimit, sample.salt, FACTORY)).toBe(sample.address);
    }

    const net = new FakeNet();
    const w = newWallet(new MemoryStorage(), net);
    await w.createVault(PASS);
    const from = await w.createAccount("Main", { factoryVersion: "2.2", dailyLimitWei: 10n ** 19n });
    const plan = await w.planMigration(from.id);
    expect(plan.factoryReady).toBe(true);
    expect(plan.fromVersion).toBe("2.2");
  });
});
