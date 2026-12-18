import { describe, expect, it } from "vitest";
import {
  ACTIVITY_LABELS,
  classifyCalldata,
  classifyFromLogs,
  TOPIC_APPROVAL,
  TOPIC_BURN_V2,
  TOPIC_DEPOSIT,
  TOPIC_MINT_V2,
  TOPIC_SWAP_V2,
  TOPIC_TRANSFER,
} from "./txClassify";
import { DEFAULT_TOKENS } from "./tokens";

const ACCT = "0x1111111111111111111111111111111111111111";
const ROUTER = "0x59Ca000000000000000000000000000000001cb1";
const USDC = "0xDd4D61DF875cc613E1372c78827a5F4C2741bf11";
const WQMS = "0x9AA510295aC664A3d5A3182a3eFe959DE2B12c34";
const padAddr = (a: string) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
const padU256 = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");

describe("classifyCalldata", () => {
  it("classifies empty calldata as native send", () => {
    expect(classifyCalldata({ to: ROUTER, valueWei: 1000n, data: "0x" }).kind).toBe("send");
    expect(classifyCalldata({ to: ROUTER, valueWei: 1000n, data: "" }).kind).toBe("send");
  });

  it("classifies UniswapV2/Qwap swap selectors as swap", () => {
    for (const sel of ["0x7ff36ab5", "0x18cbafe5", "0x38ed1739", "0xb6f9de95", "0x791ac947", "0x5c11d795"]) {
      const r = classifyCalldata({ to: ROUTER, valueWei: 10_000n, data: sel + "00".repeat(32) });
      expect(r.kind).toBe("swap");
      expect(ACTIVITY_LABELS[r.kind]).toBe("Swap");
    }
  });

  it("classifies addLiquidity and addLiquidityETH as liquidity-add", () => {
    for (const sel of ["0xe8e33700", "0xf305d719"]) {
      const r = classifyCalldata({ to: ROUTER, valueWei: 0n, data: sel + "00".repeat(32) });
      expect(r.kind).toBe("liquidity-add");
      expect(ACTIVITY_LABELS[r.kind]).toBe("Liquidity Added");
    }
  });

  it("classifies removeLiquidity and removeLiquidityETH as liquidity-remove", () => {
    for (const sel of ["0xbaa2abde", "0x02751cec", "0xaf2979eb"]) {
      const r = classifyCalldata({ to: ROUTER, valueWei: 0n, data: sel + "00".repeat(32) });
      expect(r.kind).toBe("liquidity-remove");
      expect(ACTIVITY_LABELS[r.kind]).toBe("Liquidity Removed");
    }
  });

  it("classifies ERC-20 approve with token metadata and unlimited detection", () => {
    const data = "0x095ea7b3" + padAddr(ROUTER).slice(2) + "f".repeat(64);
    const r = classifyCalldata({ to: USDC, valueWei: 0n, data, tokens: DEFAULT_TOKENS });
    expect(r.kind).toBe("approval");
    expect(r.symbol).toBe("USDC");
    expect(r.decimals).toBe(6);
    expect(r.unlimited).toBe(true);
    expect(ACTIVITY_LABELS[r.kind]).toBe("Approval");
  });

  it("classifies ERC-20 transfer with token amount and symbol", () => {
    const data = "0xa9059cbb" + padAddr(ROUTER).slice(2) + padU256(5_000_000n).slice(2);
    const r = classifyCalldata({ to: USDC, valueWei: 0n, data, tokens: DEFAULT_TOKENS });
    expect(r.kind).toBe("transfer");
    expect(r.symbol).toBe("USDC");
    expect(r.decimals).toBe(6);
    expect(r.tokenAmount).toBe("5000000");
    expect(ACTIVITY_LABELS[r.kind]).toBe("Transfer");
  });

  it("classifies WQMS deposit/withdraw as swap", () => {
    expect(classifyCalldata({ to: WQMS, valueWei: 100n, data: "0xd0e30db0", tokens: DEFAULT_TOKENS }).kind).toBe("swap");
    expect(classifyCalldata({ to: WQMS, valueWei: 0n, data: "0x2e1a7d4d" + padU256(100n).slice(2), tokens: DEFAULT_TOKENS }).kind).toBe("swap");
  });

  it("falls back to contract interaction for unknown selectors", () => {
    const r = classifyCalldata({ to: ROUTER, valueWei: 0n, data: "0xdeadbeef0000" });
    expect(r.kind).toBe("contract");
    expect(r.method).toBe("0xdeadbeef");
    expect(ACTIVITY_LABELS[r.kind]).toBe("Contract Interaction");
  });
});

describe("classifyFromLogs", () => {
  it("prioritizes Swap over Transfer logs in the same transaction", () => {
    const logs = [
      { address: USDC, topics: [TOPIC_TRANSFER, padAddr(ACCT), padAddr(ROUTER)], data: padU256(100n) },
      { address: ROUTER, topics: [TOPIC_SWAP_V2, padAddr(ROUTER), padAddr(ACCT)], data: "0x" },
    ];
    expect(classifyFromLogs(logs, ACCT, DEFAULT_TOKENS)?.kind).toBe("swap");
  });

  it("classifies Mint as liquidity-add and Burn as liquidity-remove", () => {
    expect(classifyFromLogs([{ address: ROUTER, topics: [TOPIC_MINT_V2] }], ACCT)?.kind).toBe("liquidity-add");
    expect(classifyFromLogs([{ address: ROUTER, topics: [TOPIC_BURN_V2] }], ACCT)?.kind).toBe("liquidity-remove");
  });

  it("classifies Approval log with token metadata", () => {
    const r = classifyFromLogs(
      [{ address: USDC, topics: [TOPIC_APPROVAL, padAddr(ACCT), padAddr(ROUTER)], data: padU256(1_000_000n) }],
      ACCT,
      DEFAULT_TOKENS,
    );
    expect(r?.kind).toBe("approval");
    expect(r?.symbol).toBe("USDC");
    expect(r?.tokenAmount).toBe("1000000");
    expect(r?.unlimited).toBe(false);
  });

  it("classifies outgoing ERC-20 Transfer log as transfer", () => {
    const r = classifyFromLogs(
      [{ address: USDC, topics: [TOPIC_TRANSFER, padAddr(ACCT), padAddr(ROUTER)], data: padU256(250_000n) }],
      ACCT,
      DEFAULT_TOKENS,
    );
    expect(r?.kind).toBe("transfer");
    expect(r?.symbol).toBe("USDC");
    expect(r?.tokenAmount).toBe("250000");
  });

  it("classifies WQMS Deposit log as swap", () => {
    const r = classifyFromLogs(
      [{ address: WQMS, topics: [TOPIC_DEPOSIT, padAddr(ACCT)], data: padU256(10n) }],
      ACCT,
      DEFAULT_TOKENS,
    );
    expect(r?.kind).toBe("swap");
    expect(r?.method).toBe("Wrap QMS");
  });

  it("returns null for empty logs", () => {
    expect(classifyFromLogs([], ACCT)).toBeNull();
  });
});
