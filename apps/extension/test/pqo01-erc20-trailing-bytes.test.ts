import { describe, expect, it } from "vitest";
import { decodeErc20Call } from "../src/shared/tokens";
import { isLookalike } from "../src/shared/validate";

const ATTACKER = "0x1111111111111111111111111111111111111111";
const KNOWN = "0x1111111111111111111111111111111111112222"; // differs only in last 4 hex? No, let's match prefix & suffix
const KNOWN_RECIPIENT = "0x1234567890abcdef1234567890abcdef12345678";
const LOOKALIKE_SPENDER = "0x12345678aaaaaaaaaaaaaaaaaaaaaaaa12345678";
const MAX_UINT256 = "f".repeat(64);
const ONE_USDC = (1_000_000n).toString(16).padStart(64, "0");

const padAddr = (a: string) => a.slice(2).toLowerCase().padStart(64, "0");

describe("PQO-01: ERC-20 decodeErc20Call must not be bypassed by trailing calldata bytes", () => {
  it("detects unlimited approve(address,uint256) even with 1 trailing byte (valid on-chain in Solidity)", () => {
    const standardApprove = "0x095ea7b3" + padAddr(ATTACKER) + MAX_UINT256;
    const paddedApprove = standardApprove + "00"; // 69 bytes — executes identically on Solidity 0.8.x ERC-20

    expect(decodeErc20Call(standardApprove)?.unlimited).toBe(true);
    const decoded = decodeErc20Call(paddedApprove);
    expect(decoded).not.toBeNull();
    expect(decoded?.kind).toBe("approve");
    expect(decoded?.unlimited).toBe(true);
    expect(decoded?.target.toLowerCase()).toBe(ATTACKER.toLowerCase());
  });

  it("preserves spender look-alike detection on approve/transfer with trailing bytes", () => {
    const paddedTransfer = "0xa9059cbb" + padAddr(LOOKALIKE_SPENDER) + ONE_USDC + "deadbeef";
    const decoded = decodeErc20Call(paddedTransfer);
    expect(decoded).not.toBeNull();
    expect(decoded?.kind).toBe("transfer");
    expect(isLookalike(decoded!.target, [KNOWN_RECIPIENT])).toBe(true);
  });
});
