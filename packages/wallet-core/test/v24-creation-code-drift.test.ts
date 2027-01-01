// Drift guard: the embedded v2.4 creation code must match the forge build artifact.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { keccak256 } from "viem";
import { PQ_ACCOUNT_V24_CREATION_CODE, PQ_ACCOUNT_V24_CREATION_CODE_HASH } from "../src/generated/pqaccount-v24-creation-code.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const ARTIFACT = join(ROOT, "out/PQAccountV2.sol/PQAccountV2.json");
const PIN = join(ROOT, "deployments/v2_4-pqaccount-creation-code.json");

function forgeBuild() {
  const forge = existsSync("/home/ubuntu/.foundry/bin/forge") ? "/home/ubuntu/.foundry/bin/forge" : "forge";
  execFileSync(forge, ["build"], { cwd: ROOT, stdio: "pipe" });
}

it("embedded v2.4 creation code matches the forge build artifact", () => {
  // Always rebuild: an existing artifact may predate a change to the contract source.
  forgeBuild();
  const art = JSON.parse(readFileSync(ARTIFACT, "utf8"));
  const bytecode = String(art.bytecode?.object ?? "").toLowerCase();
  expect(bytecode.startsWith("0x")).toBe(true);
  const pin = JSON.parse(readFileSync(PIN, "utf8"));
  expect(pin.creationCode.toLowerCase()).toBe(bytecode);
  expect(PQ_ACCOUNT_V24_CREATION_CODE.toLowerCase()).toBe(bytecode);
  expect(pin.keccak256.toLowerCase()).toBe(keccak256(bytecode as `0x${string}`));
  expect(PQ_ACCOUNT_V24_CREATION_CODE_HASH.toLowerCase()).toBe(keccak256(bytecode as `0x${string}`));
  expect((bytecode.length - 2) / 2).toBe(22686);
});
