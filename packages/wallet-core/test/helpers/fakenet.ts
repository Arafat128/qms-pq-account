import { decodeFunctionData, getAddress, hexToBytes, toFunctionSelector, type Address, type Hex } from "viem";
import type { AccountChainState, BundlerClient, ChainReader, GasEstimate, GasPrice, UserOpReceipt } from "../../src/chain.ts";
import { CoreError } from "../../src/errors.ts";
import { lmsVerify, WALLET_SIG_LEN } from "../../src/lms.ts";
import { ACCOUNT_ABI, FACTORY_ABI, nonceKey, predictAccountAddress, userOpHash, type PackedUserOperation, type UserOperationV07 } from "../../src/userop.ts";
import { ENTRYPOINT_V07, PQ_ACCOUNT_FACTORY } from "../../src/constants.ts";

interface Acct {
  epoch: bigint; I: Hex; root: Hex; leavesUsed: number; pending: { I: Hex; root: Hex; executeAfter: number } | null;
  dailyLimit: bigint; spent: bigint; gasCapWei: bigint; delay: number;
}

const sel = (sig: string) => toFunctionSelector(sig);
const KEYMGMT = new Set([sel("proposeKeyRotation(bytes16,bytes32)"), sel("cancelKeyRotation()"), sel("rotateKeyEmergency(bytes16,bytes32)")]);
const FINALIZE = sel("finalizeKeyRotation(bytes32)");

/**
 * In-memory EntryPoint + PQAccountV2 + bundler with the contract's rules: leaf bound to the 2D nonce (seq 0),
 * leaves >= 1008 only for propose/cancel/emergency, finalize only signed by the pending key at epoch + 1 and only
 * from executeAfter, emergency only after 896 used leaves, gas cost cap and daily limit. Every signature it ever
 * sees (included or not) is recorded per (key, leaf), so any one-time-key reuse is caught.
 */
export class FakeNet implements ChainReader, BundlerClient {
  accounts = new Map<Address, Acct>();
  nonces = new Map<string, bigint>();
  seen = new Map<string, string>();
  reuse: string[] = [];
  receipts = new Map<string, UserOpReceipt>();
  sent: UserOperationV07[] = [];
  dropNext = 0;
  offline = false;
  lieAboutHash = false;
  block = 100n;
  now = 1_800_000_000;
  maxFee = 1_000_000_000n;

  private up() { if (this.offline) throw new CoreError("CHAIN", "network down"); }

  async chainId() { this.up(); return 19480; }

  async accountState(a: Address): Promise<AccountChainState> {
    this.up();
    const x = this.accounts.get(getAddress(a));
    return x ? { deployed: true, epoch: x.epoch, root: x.root, I: x.I, leavesUsed: x.leavesUsed, pending: x.pending ? { ...x.pending } : null, gasCostCapWei: x.gasCapWei }
      : { deployed: false, epoch: 0n, root: null, I: null, leavesUsed: 0, pending: null, gasCostCapWei: null };
  }

  async leafUsage(a: Address, epoch: bigint, leaves: number[]) {
    this.up();
    return leaves.map((q) => (this.nonces.get(getAddress(a) + ":" + nonceKey(epoch, q)) ?? 0n) > 0n);
  }

  async entryPointUserOpHash(p: PackedUserOperation): Promise<Hex> {
    this.up();
    const op: UserOperationV07 = {
      sender: p.sender, nonce: p.nonce, callData: p.callData, signature: "0x",
      ...(p.initCode !== "0x" ? { factory: ("0x" + p.initCode.slice(2, 42)) as Address, factoryData: ("0x" + p.initCode.slice(42)) as Hex } : {}),
      verificationGasLimit: BigInt("0x" + p.accountGasLimits.slice(2, 34)), callGasLimit: BigInt("0x" + p.accountGasLimits.slice(34)),
      preVerificationGas: p.preVerificationGas, maxPriorityFeePerGas: BigInt("0x" + p.gasFees.slice(2, 34)), maxFeePerGas: BigInt("0x" + p.gasFees.slice(34)),
    };
    return this.lieAboutHash ? (("0x" + "ab".repeat(32)) as Hex) : userOpHash(op, 19480);
  }

  async factoryAddress(I: Hex, root: Hex, limit: bigint, salt: bigint) { this.up(); return predictAccountAddress(I, root, limit, salt); }
  async latestTimestamp() { this.up(); return this.now; }
  async spendRoom(a: Address) {
    this.up();
    const x = this.accounts.get(getAddress(a))!;
    return { remainingToday: x.dailyLimit > x.spent ? x.dailyLimit - x.spent : 0n, allowlisted: false };
  }
  async spendInfo(a: Address) {
    this.up();
    const x = this.accounts.get(getAddress(a))!;
    return { dailyLimit: x.dailyLimit, remainingToday: x.dailyLimit > x.spent ? x.dailyLimit - x.spent : 0n };
  }
  async supportedEntryPoints() { return [] as Address[]; }
  async gasPrice(): Promise<GasPrice> { this.up(); return { maxFeePerGas: this.maxFee, maxPriorityFeePerGas: this.maxFee }; }
  async estimate(): Promise<GasEstimate> { this.up(); return { callGasLimit: 50_000n, verificationGasLimit: 400_000n, preVerificationGas: 60_000n }; }

  async send(op: UserOperationV07): Promise<Hex> {
    this.up();
    const sender = getAddress(op.sender);
    const hash = userOpHash({ ...op, signature: "0x" }, 19480);
    const sig = hexToBytes(op.signature);
    if (sig.length !== WALLET_SIG_LEN) throw new CoreError("BUNDLER", "AA24 signature length");
    const q = new DataView(sig.buffer, sig.byteOffset).getUint32(0, false);
    let acct = this.accounts.get(sender);
    let deploying = false;
    if (!acct) {
      if (!op.factory || getAddress(op.factory) !== getAddress(PQ_ACCOUNT_FACTORY)) throw new CoreError("BUNDLER", "AA20 account not deployed");
      const [I, root, limit, salt] = decodeFunctionData({ abi: FACTORY_ABI, data: op.factoryData! }).args as [Hex, Hex, bigint, bigint];
      if (predictAccountAddress(I, root, limit, salt) !== sender) throw new CoreError("BUNDLER", "AA14 initCode must return sender");
      acct = { epoch: 0n, I: I.toLowerCase() as Hex, root: root.toLowerCase() as Hex, leavesUsed: 0, pending: null, dailyLimit: limit, spent: 0n, gasCapWei: 10n ** 16n, delay: 172800 };
      deploying = true;
    } else if (op.factory) throw new CoreError("BUNDLER", "AA10 sender already constructed");
    if (op.nonce & ((1n << 64n) - 1n)) throw new CoreError("BUNDLER", "AA24 nonce sequence must be 0");
    if (Number((op.nonce >> 64n) & 0xffffffffn) !== q) throw new CoreError("BUNDLER", "AA24 leaf/nonce mismatch");
    const epoch = op.nonce >> 96n;
    const selector = op.callData.slice(0, 10) as Hex;
    let signer: { I: Hex; root: Hex };
    if (epoch === acct.epoch) {
      if (selector === FINALIZE) throw new CoreError("BUNDLER", "AA24 finalize with current key");
      if (q >= 1008 && !KEYMGMT.has(selector)) throw new CoreError("BUNDLER", "AA24 reserved leaf");
      signer = acct;
    } else if (epoch === acct.epoch + 1n) {
      if (!acct.pending || op.callData !== FINALIZE + acct.pending.root.slice(2)) throw new CoreError("BUNDLER", "AA24 pending key may only finalize");
      if (this.now < acct.pending.executeAfter) throw new CoreError("BUNDLER", "AA22 not due");
      signer = acct.pending;
    } else throw new CoreError("BUNDLER", "AA24 wrong epoch");
    const gas = op.verificationGasLimit + op.callGasLimit + op.preVerificationGas;
    if (gas > acct.gasCapWei / op.maxFeePerGas) throw new CoreError("BUNDLER", "AA24 gas cost cap");
    const seenKey = signer.root + ":" + q;
    const prev = this.seen.get(seenKey);
    if (prev !== undefined && prev !== hash) this.reuse.push(seenKey);
    this.seen.set(seenKey, hash);
    const nk = sender + ":" + nonceKey(epoch, q);
    if ((this.nonces.get(nk) ?? 0n) > 0n) throw new CoreError("BUNDLER", "AA25 invalid account nonce");
    if (!lmsVerify({ lmsType: 6, lmotsType: 3, I: hexToBytes(signer.I), root: hexToBytes(signer.root) }, hexToBytes(hash), sig)) throw new CoreError("BUNDLER", "AA24 signature error");
    this.sent.push(op);
    if (this.dropNext > 0) { this.dropNext--; return hash; }
    if (deploying) this.accounts.set(sender, acct);
    this.nonces.set(nk, 1n);
    if (epoch === acct.epoch) acct.leavesUsed += 1;
    let success = true, reason: string | undefined;
    const call = decodeFunctionData({ abi: ACCOUNT_ABI, data: op.callData });
    const activate = (I: Hex, root: Hex, used: number) => { acct!.epoch += 1n; acct!.I = I.toLowerCase() as Hex; acct!.root = root.toLowerCase() as Hex; acct!.leavesUsed = used; acct!.pending = null; };
    if (call.functionName === "execute") {
      const [dest, value] = call.args as [Address, bigint, Hex];
      if (getAddress(dest) === getAddress(ENTRYPOINT_V07)) { success = false; reason = "ForbiddenTarget"; }
      else if (getAddress(dest) !== sender && value > 0n) {
        if (acct.spent + value > acct.dailyLimit) { success = false; reason = "DailyLimitExceeded"; } else acct.spent += value;
      }
    } else if (call.functionName === "proposeKeyRotation") {
      const [I, root] = call.args as [Hex, Hex];
      if (acct.pending) { success = false; reason = "RotationAlreadyPending"; } else acct.pending = { I: I.toLowerCase() as Hex, root: root.toLowerCase() as Hex, executeAfter: this.now + acct.delay };
    } else if (call.functionName === "cancelKeyRotation") {
      if (!acct.pending) { success = false; reason = "NoPendingRotation"; } else acct.pending = null;
    } else if (call.functionName === "finalizeKeyRotation") {
      activate(acct.pending!.I, acct.pending!.root, 1);
    } else if (call.functionName === "rotateKeyEmergency") {
      const [I, root] = call.args as [Hex, Hex];
      if (acct.leavesUsed < 896) { success = false; reason = "EmergencyRotationLocked"; } else activate(I, root, 0);
    } else { success = false; reason = "unsupported in fake"; }
    this.block += 1n;
    this.receipts.set(hash, { userOpHash: hash, success, reason, actualGasUsed: 280_000n, actualGasCost: 280_000n * op.maxFeePerGas, txHash: hash, blockNumber: this.block });
    return hash;
  }

  async receipt(h: Hex) { this.up(); return this.receipts.get(h.toLowerCase()) ?? null; }

  /** Simulate an op signed elsewhere (e.g. another device holding the same key) being included at leaf q. */
  markUsed(a: Address, epoch: bigint, q: number) {
    this.nonces.set(getAddress(a) + ":" + nonceKey(epoch, q), 1n);
    const x = this.accounts.get(getAddress(a));
    if (x && x.epoch === epoch) x.leavesUsed += 1;
  }
}
