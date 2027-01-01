import {
  concat, encodeAbiParameters, encodeFunctionData, getAddress, getContractAddress, keccak256, pad, toHex, type Abi, type Address, type Hex,
} from "viem";
import { BUNDLER_EXECUTOR_GAS_MULTIPLIER, ENTRYPOINT_V07, MAX_GAS_PER_OP, PQ_ACCOUNT_FACTORY } from "./constants.ts";
import { creationCodeForFactory } from "./factories.ts";
import { WALLET_SIG_LEN } from "./lms.ts";

export const ACCOUNT_ABI = [
  { type: "function", name: "execute", stateMutability: "nonpayable", inputs: [{ name: "dest", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" }], outputs: [] },
  { type: "function", name: "proposeKeyRotation", stateMutability: "nonpayable", inputs: [{ name: "I", type: "bytes16" }, { name: "root", type: "bytes32" }], outputs: [] },
  { type: "function", name: "cancelKeyRotation", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "finalizeKeyRotation", stateMutability: "nonpayable", inputs: [{ name: "root", type: "bytes32" }], outputs: [] },
  { type: "function", name: "keyEpoch", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
  { type: "function", name: "lmsRoot", stateMutability: "view", inputs: [], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "lmsI", stateMutability: "view", inputs: [], outputs: [{ type: "bytes16" }] },
  { type: "function", name: "leavesUsed", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "pendingKeyRotation", stateMutability: "view", inputs: [], outputs: [{ name: "I", type: "bytes16" }, { name: "root", type: "bytes32" }, { name: "executeAfter", type: "uint48" }] },
  { type: "function", name: "finalizeTried", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "VERSION", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "gasCostCapGwei", stateMutability: "view", inputs: [], outputs: [{ type: "uint48" }] },
  { type: "function", name: "rotationGasCostCapGwei", stateMutability: "view", inputs: [], outputs: [{ type: "uint48" }] },
  { type: "function", name: "remainingToday", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "dailyLimit", stateMutability: "view", inputs: [], outputs: [{ type: "uint128" }] },
  { type: "function", name: "pendingDailyLimit", stateMutability: "view", inputs: [], outputs: [{ name: "value", type: "uint128" }, { name: "executeAfter", type: "uint48" }] },
  { type: "function", name: "setDailyLimit", stateMutability: "nonpayable", inputs: [{ name: "newLimit", type: "uint128" }], outputs: [] },
  { type: "function", name: "cancelDailyLimitIncrease", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "setTokenDailyLimit", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }, { name: "newLimit", type: "uint256" }], outputs: [] },
  { type: "function", name: "cancelTokenDailyLimitIncrease", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }], outputs: [] },
  { type: "function", name: "setAllowlisted", stateMutability: "nonpayable", inputs: [{ name: "target", type: "address" }, { name: "allowed", type: "bool" }], outputs: [] },
  { type: "function", name: "isAllowlisted", stateMutability: "view", inputs: [{ name: "target", type: "address" }], outputs: [{ type: "bool" }] },
  // V2.2: a proposal is recorded in validation (KeyRotationRecorded) and its delay starts in execution (KeyRotationProposed).
  { type: "event", name: "KeyRotationRecorded", inputs: [{ name: "newEpoch", type: "uint64", indexed: true }, { name: "I", type: "bytes16", indexed: false }, { name: "root", type: "bytes32", indexed: false }] },
  { type: "event", name: "KeyRotationProposed", inputs: [{ name: "newEpoch", type: "uint64", indexed: true }, { name: "I", type: "bytes16", indexed: false }, { name: "root", type: "bytes32", indexed: false }, { name: "executeAfter", type: "uint48", indexed: false }] },
  { type: "event", name: "KeyRotationCancelled", inputs: [{ name: "newEpoch", type: "uint64", indexed: true }, { name: "I", type: "bytes16", indexed: false }, { name: "root", type: "bytes32", indexed: false }] },
  { type: "event", name: "KeyRotated", inputs: [{ name: "epoch", type: "uint64", indexed: true }, { name: "I", type: "bytes16", indexed: false }, { name: "root", type: "bytes32", indexed: false }] },
  { type: "error", name: "RotationNotRecorded", inputs: [] },
  { type: "error", name: "NoPendingRotation", inputs: [] },
  { type: "error", name: "RotationNotReady", inputs: [{ name: "executeAfter", type: "uint48" }] },
  { type: "error", name: "RootMismatch", inputs: [] },
  { type: "error", name: "InvalidKey", inputs: [] },
] as const satisfies Abi;

export const FACTORY_ABI = [
  { type: "function", name: "createAccount", stateMutability: "nonpayable", inputs: [{ name: "I", type: "bytes16" }, { name: "root", type: "bytes32" }, { name: "dailyLimit", type: "uint128" }, { name: "salt", type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "getAddress", stateMutability: "view", inputs: [{ name: "I", type: "bytes16" }, { name: "root", type: "bytes32" }, { name: "dailyLimit", type: "uint128" }, { name: "salt", type: "uint256" }], outputs: [{ type: "address" }] },
] as const satisfies Abi;

const PACKED_TUPLE = {
  name: "userOp", type: "tuple", components: [
    { name: "sender", type: "address" }, { name: "nonce", type: "uint256" }, { name: "initCode", type: "bytes" },
    { name: "callData", type: "bytes" }, { name: "accountGasLimits", type: "bytes32" }, { name: "preVerificationGas", type: "uint256" },
    { name: "gasFees", type: "bytes32" }, { name: "paymasterAndData", type: "bytes" }, { name: "signature", type: "bytes" },
  ],
} as const;

export const ENTRYPOINT_ABI = [
  { type: "function", name: "getNonce", stateMutability: "view", inputs: [{ name: "sender", type: "address" }, { name: "key", type: "uint192" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "getUserOpHash", stateMutability: "view", inputs: [PACKED_TUPLE], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
] as const satisfies Abi;

/** ERC-4337 v0.7 UserOperation in its RPC (unpacked) shape. No paymaster support: the account pays its own gas. */
export interface UserOperationV07 {
  sender: Address;
  nonce: bigint;
  factory?: Address;
  factoryData?: Hex;
  callData: Hex;
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  signature: Hex;
}

export interface PackedUserOperation {
  sender: Address; nonce: bigint; initCode: Hex; callData: Hex; accountGasLimits: Hex; preVerificationGas: bigint;
  gasFees: Hex; paymasterAndData: Hex; signature: Hex;
}

const U128 = 1n << 128n;

export function packUint128s(hi: bigint, lo: bigint): Hex {
  if (hi < 0n || lo < 0n || hi >= U128 || lo >= U128) throw new Error("gas value out of uint128 range");
  return pad(toHex((hi << 128n) | lo), { size: 32 });
}

export const initCodeOf = (op: UserOperationV07): Hex => (op.factory ? concat([op.factory, op.factoryData ?? "0x"]) : "0x");

export function packUserOp(op: UserOperationV07): PackedUserOperation {
  return {
    sender: op.sender, nonce: op.nonce, initCode: initCodeOf(op), callData: op.callData,
    accountGasLimits: packUint128s(op.verificationGasLimit, op.callGasLimit), preVerificationGas: op.preVerificationGas,
    gasFees: packUint128s(op.maxPriorityFeePerGas, op.maxFeePerGas), paymasterAndData: "0x", signature: op.signature,
  };
}

/** EntryPoint v0.7 getUserOpHash, computed locally so a dishonest RPC cannot choose what the wallet signs. */
export function userOpHash(op: UserOperationV07, chainId: number, entryPoint: Address = ENTRYPOINT_V07): Hex {
  const p = packUserOp(op);
  const inner = keccak256(encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "bytes32" }, { type: "bytes32" }],
    [p.sender, p.nonce, keccak256(p.initCode), keccak256(p.callData), p.accountGasLimits, p.preVerificationGas, p.gasFees, keccak256(p.paymasterAndData)],
  ));
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }, { type: "uint256" }], [inner, entryPoint, BigInt(chainId)]));
}

export function toRpcUserOp(op: UserOperationV07): Record<string, Hex> {
  const o: Record<string, Hex> = {
    sender: op.sender, nonce: toHex(op.nonce), callData: op.callData, callGasLimit: toHex(op.callGasLimit),
    verificationGasLimit: toHex(op.verificationGasLimit), preVerificationGas: toHex(op.preVerificationGas),
    maxFeePerGas: toHex(op.maxFeePerGas), maxPriorityFeePerGas: toHex(op.maxPriorityFeePerGas), signature: op.signature,
  };
  if (op.factory) { o.factory = op.factory; o.factoryData = op.factoryData ?? "0x"; }
  return o;
}

const HANDLE_OPS_ABI = [{
  type: "function", name: "handleOps", stateMutability: "nonpayable", inputs: [{ ...PACKED_TUPLE, name: "ops", type: "tuple[]" }, { name: "beneficiary", type: "address" }], outputs: [],
}] as const satisfies Abi;

/** The bundler limits the core mirrors (Alto max-gas-per-user-op and executor-gas-multiplier). */
export interface BundlerGasLimits { maxGasPerOp: bigint; executorGasMultiplier: bigint }
export const DEFAULT_BUNDLER_GAS_LIMITS: BundlerGasLimits = { maxGasPerOp: MAX_GAS_PER_OP, executorGasMultiplier: BUNDLER_EXECUTOR_GAS_MULTIPLIER };

export interface BundleGasFigures {
  /** Never below Alto's bundle gas limit for this op (what Alto checks against max-gas-per-user-op). */
  altoUpper: bigint;
  /** Never above Alto's bundle gas limit for this op (the gas the bundle transaction actually gets). */
  altoLower: bigint;
  /** Never below the EIP-7623 calldata floor of the bundle transaction (Prague: gasLimit must reach it). */
  floor7623: bigint;
}

/** handleOps([op], beneficiary) calldata, as the bundler sends it to the EntryPoint. */
export const handleOpsCalldata = (op: UserOperationV07, beneficiary: Address): Hex =>
  encodeFunctionData({ abi: HANDLE_OPS_ABI, functionName: "handleOps", args: [[packUserOp(op)], beneficiary] });

const U256_MAX = (1n << 256n) - 1n;
const handleOpsData = (op: UserOperationV07, fill: 0 | 255): Hex => {
  const sigLen = (op.signature.length - 2) / 2;
  const signature = toHex(new Uint8Array(sigLen).fill(fill));
  const beneficiary = fill ? "0xffffffffffffffffffffffffffffffffffffffff" : "0x0000000000000000000000000000000000000000";
  return handleOpsCalldata({ ...op, nonce: fill ? U256_MAX : 0n, signature }, beneficiary);
};

/**
 * Bounds on the bundle transaction Alto 0.0.21 builds for this single op (calculateAA95GasFloor x executor multiplier:
 * zero calldata bytes at 4 gas, others at 16) and on its EIP-7623 floor (21000 + 10 x (zero bytes + 4 x others)).
 * Bytes the core does not know when it prepares the op (the signature, the nonce, which follows the leaf reserved
 * later, and the bundler's beneficiary) count at 16 gas for altoUpper, 4 gas for altoLower and as non-zero for the floor.
 */
export function bundleGasFigures(op: UserOperationV07, executorGasMultiplier: bigint): BundleGasFigures {
  const a = handleOpsData(op, 0), b = handleOpsData(op, 255);
  let zero = 0, nonZero = 0, unknown = 0;
  for (let i = 2; i < a.length; i += 2) {
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1]) unknown++;
    else if (a[i] === "0" && a[i + 1] === "0") zero++;
    else nonZero++;
  }
  const exec = ((op.callGasLimit + 10_000n) * 64n) / 63n + op.verificationGasLimit + 30_000n;
  const known = BigInt(zero * 4 + nonZero * 16);
  return {
    altoUpper: ((exec + known + BigInt(unknown * 16)) * executorGasMultiplier) / 100n,
    altoLower: ((exec + known + BigInt(unknown * 4)) * executorGasMultiplier) / 100n,
    floor7623: 21_000n + 10n * BigInt(zero + 4 * (nonZero + unknown)),
  };
}

/**
 * R4-04 / R4-05: on a chain with EIP-7623 the bundle transaction fails (GasFloorMoreThanGasLimit) when Alto's gas limit
 * is below the calldata floor, after the op was signed. Raise verificationGasLimit (unused verification gas is not
 * charged a penalty in EntryPoint v0.7) until even the lowest possible Alto limit covers the floor. Changes nothing
 * when it already does.
 */
export function fitEip7623Floor<T extends UserOperationV07>(op: T, executorGasMultiplier: bigint): T {
  let out = op;
  for (let i = 0; i < 8; i++) {
    const f = bundleGasFigures(out, executorGasMultiplier);
    if (f.floor7623 <= f.altoLower) return out;
    const need = (f.floor7623 * 100n + executorGasMultiplier - 1n) / executorGasMultiplier - (f.altoLower * 100n) / executorGasMultiplier;
    out = { ...out, verificationGasLimit: out.verificationGasLimit + need + 64n };
  }
  throw new Error("could not fit the EIP-7623 calldata floor");
}

/**
 * Gas the bundler checks a single UserOp against max-gas-per-user-op (altoUpper, never below Alto's own figure).
 * When the EIP-7623 floor is above the lowest possible Alto bundle gas limit, the op cannot land on a Prague chain
 * as it is: report more than maxGasPerOp so it is refused (prepare raises verificationGasLimit first, see fitEip7623Floor).
 */
export function bundlerTxGasBound(op: UserOperationV07, executorGasMultiplier: bigint = BUNDLER_EXECUTOR_GAS_MULTIPLIER, maxGasPerOp: bigint = MAX_GAS_PER_OP): bigint {
  const f = bundleGasFigures(op, executorGasMultiplier);
  if (f.floor7623 > f.altoLower) return f.floor7623 > maxGasPerOp ? f.floor7623 : maxGasPerOp + 1n;
  return f.altoUpper;
}

/** PQAccountV2 binds the leaf to the 2D nonce: key = keyEpoch << 32 | q, sequence 0. */
export const nonceKey = (epoch: bigint, q: number): bigint => (epoch << 32n) | BigInt(q);
export const nonceForLeaf = (epoch: bigint, q: number): bigint => nonceKey(epoch, q) << 64n;

/** Right length and type codes, so bundler gas estimation sees the true calldata size. Never valid. */
export function dummySignature(q: number): Hex {
  const b = new Uint8Array(WALLET_SIG_LEN).fill(0x5a);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, q, false); dv.setUint32(4, 3, false); dv.setUint32(2184, 6, false);
  return toHex(b);
}

const creationCodeChecked = new Set<string>();

/** CREATE2 address the matching factory deploys for (I, root, dailyLimit, salt). The address commits to the initial key and limit. */
export function predictAccountAddress(I: Hex, root: Hex, dailyLimit: bigint, salt = 0n, factory: Address = PQ_ACCOUNT_FACTORY, entryPoint: Address = ENTRYPOINT_V07): Address {
  const key = factory.toLowerCase();
  const { code, hash } = creationCodeForFactory(factory);
  if (!creationCodeChecked.has(key)) {
    if (keccak256(code) !== hash) throw new Error("embedded PQAccount creation code is corrupted");
    creationCodeChecked.add(key);
  }
  const args = encodeAbiParameters([{ type: "address" }, { type: "bytes16" }, { type: "bytes32" }, { type: "uint128" }], [entryPoint, I, root, dailyLimit]);
  return getAddress(getContractAddress({ opcode: "CREATE2", from: factory, salt: pad(toHex(salt), { size: 32 }), bytecode: concat([code, args]) }));
}
