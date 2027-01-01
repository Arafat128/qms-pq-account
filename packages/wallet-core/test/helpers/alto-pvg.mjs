// Local Alto 0.0.21 preVerificationGas helper for the final-retries harness.
// Uses calcExecutionPvgComponent with the bundler's geth defaults and supportsEip7623: false.
import { calcExecutionPvgComponent } from "../../../../bundler/node_modules/@pimlico/alto/esm/rpc/estimation/preVerificationGasCalculator.js";

const config = {
  chainId: 19480,
  entrypoints: ["0x0000000071727De22E5E9d8BAf0edAc6f37da032"],
  chainType: "geth",
  supportsEip7623: false,
  utilityWalletAddress: "0x" + "55".repeat(20),
  maxGasPerUserOp: 7000000n,
  executorGasMultiplier: 100,
  transactionGasStipend: 21000n,
  calldataZeroByteGas: 4n,
  calldataNonZeroByteGas: 16n,
  eip7623FloorPerTokenGas: 10n,
  eip7623TokensPerNonzeroByte: 4n,
  v7CallGasLimitMultiplier: 100,
  v7PaymasterPostOpGasLimitMultiplier: 120,
};

const big = (v) => (typeof v === "bigint" ? v : BigInt(v));

function normalize(op) {
  return {
    sender: op.sender,
    nonce: big(op.nonce),
    factory: op.factory ?? null,
    factoryData: op.factoryData ?? null,
    callData: op.callData,
    callGasLimit: big(op.callGasLimit),
    verificationGasLimit: big(op.verificationGasLimit),
    preVerificationGas: big(op.preVerificationGas),
    maxFeePerGas: big(op.maxFeePerGas),
    maxPriorityFeePerGas: big(op.maxPriorityFeePerGas),
    paymaster: op.paymaster ?? null,
    paymasterVerificationGasLimit: op.paymasterVerificationGasLimit == null ? null : big(op.paymasterVerificationGasLimit),
    paymasterPostOpGasLimit: op.paymasterPostOpGasLimit == null ? null : big(op.paymasterPostOpGasLimit),
    paymasterData: op.paymasterData ?? null,
    signature: op.signature,
  };
}

/** Alto's required execution PVG for this RPC user operation. */
export function altoPvg(op) {
  const plain = calcExecutionPvgComponent({ userOp: normalize(op), supportsEip7623: false, config });
  return { plain };
}
