import {
  concat, encodeAbiParameters, encodeFunctionData, getAddress, getContractAddress, keccak256, pad, toHex, type Abi, type Address, type Hex,
} from "viem";
import { ENTRYPOINT_V07, MAX_GAS_PER_OP, PQ_ACCOUNT_FACTORY } from "./constants.ts";
import { PQ_ACCOUNT_CREATION_CODE, PQ_ACCOUNT_CREATION_CODE_HASH } from "./deployment.ts";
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
  { type: "function", name: "gasCostCapGwei", stateMutability: "view", inputs: [], outputs: [{ type: "uint48" }] },
  { type: "function", name: "remainingToday", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "dailyLimit", stateMutability: "view", inputs: [], outputs: [{ type: "uint128" }] },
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

/**
 * Upper bound on the bundle transaction gas the Alto bundler checks a single UserOp against (its AA95 gas floor,
 * scaled by the executor multiplier, default 105%). Alto rejects the UserOp when this exceeds max-gas-per-user-op.
 * The handleOps calldata cost depends on the bundler's beneficiary address, so every calldata byte is counted at
 * 16 gas; the bound is therefore never below Alto's own figure (by at most 12 gas per beneficiary byte).
 */
export function bundlerTxGasBound(op: UserOperationV07, executorGasMultiplier: bigint): bigint {
  const data = encodeFunctionData({ abi: HANDLE_OPS_ABI, functionName: "handleOps", args: [[packUserOp(op)], "0xffffffffffffffffffffffffffffffffffffffff"] });
  const calldataCost = BigInt(((data.length - 2) / 2) * 16);
  const floor = ((op.callGasLimit + 10_000n) * 64n) / 63n + op.verificationGasLimit + 30_000n + calldataCost;
  const alto = (floor * executorGasMultiplier) / 100n;
  // D-04: on a chain with EIP-7623 (Prague) a transaction needs gasLimit >= 21000 + 10 x tokens, with tokens =
  // zero bytes + 4 x non-zero bytes of its calldata. Alto sets the bundle gas limit from its AA95 floor, so when the
  // 7623 floor is higher the bundle transaction fails ("GasFloorMoreThanGasLimit") after the op was signed. Count the
  // floor, over calldata encoded with the all-0xff beneficiary (every beneficiary byte non-zero, so never fewer
  // tokens than the real one), and never report less than it.
  let tokens = 0;
  for (let i = 2; i < data.length; i += 2) tokens += data[i] === "0" && data[i + 1] === "0" ? 1 : 4;
  const eip7623 = 21_000n + 10n * BigInt(tokens);
  // Above Alto's own limit the bundle cannot carry the floor: report more than MAX_GAS_PER_OP so the op is refused.
  if (eip7623 > alto) return eip7623 > MAX_GAS_PER_OP ? eip7623 : MAX_GAS_PER_OP + 1n;
  return alto;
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

let creationCodeChecked = false;

/** CREATE2 address the V2 factory deploys for (I, root, dailyLimit, salt). The address commits to the initial key and limit. */
export function predictAccountAddress(I: Hex, root: Hex, dailyLimit: bigint, salt = 0n, factory: Address = PQ_ACCOUNT_FACTORY, entryPoint: Address = ENTRYPOINT_V07): Address {
  if (!creationCodeChecked) {
    if (keccak256(PQ_ACCOUNT_CREATION_CODE) !== PQ_ACCOUNT_CREATION_CODE_HASH) throw new Error("embedded PQAccount creation code is corrupted");
    creationCodeChecked = true;
  }
  const args = encodeAbiParameters([{ type: "address" }, { type: "bytes16" }, { type: "bytes32" }, { type: "uint128" }], [entryPoint, I, root, dailyLimit]);
  return getAddress(getContractAddress({ opcode: "CREATE2", from: factory, salt: pad(toHex(salt), { size: 32 }), bytecode: concat([PQ_ACCOUNT_CREATION_CODE, args]) }));
}
