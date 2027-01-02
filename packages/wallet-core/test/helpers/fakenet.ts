import { decodeFunctionData, getAddress, hexToBytes, toFunctionSelector, type Address, type Hex } from "viem";
import type { AccountChainState, BundlerClient, ChainReader, GasEstimate, GasPrice, LandedUserOp, UserOpReceipt } from "../../src/chain.ts";
import { CoreError } from "../../src/errors.ts";
import { lmsVerify, WALLET_SIG_LEN } from "../../src/lms.ts";
import { ACCOUNT_ABI, FACTORY_ABI, nonceKey, predictAccountAddress, userOpHash, type PackedUserOperation, type UserOperationV07 } from "../../src/userop.ts";
import { CANCEL_ONLY_LEAVES_START, ENTRYPOINT_V07, NORMAL_LEAVES, PQ_ACCOUNT_FACTORY } from "../../src/constants.ts";
import { accountVersionOf, factoryByAddress } from "../../src/factories.ts";

interface Acct {
  epoch: bigint; I: Hex; root: Hex; leavesUsed: number; pending: { I: Hex; root: Hex; executeAfter: number } | null;
  retired: Set<string>;
  dailyLimit: bigint; pendingLimit?: { value: bigint; executeAfter: number } | null; spent: bigint; gasCapWei: bigint; delay: number;
  /** R5: set to emulate PQAccountV2.3 (rotationGasCostCapGwei = max(gasCostCap, 0.05 QMS)); unset = V2.2. */
  rotationFloorWei?: bigint;
  factory: Address;
  version: "2.2" | "2.4";
  finalizeTried: boolean;
}

const sel = (sig: string) => toFunctionSelector(sig);
const KEYMGMT = new Set([sel("proposeKeyRotation(bytes16,bytes32)"), sel("cancelKeyRotation()")]);
const FINALIZE = sel("finalizeKeyRotation(bytes32)");

/**
 * In-memory EntryPoint + PQAccountV2 + bundler with the contract's rules: leaf bound to the 2D nonce (seq 0),
 * V2.2 leaf classes and validation-time propose/cancel, finalize only signed by the pending key at epoch + 1 and only
 * from executeAfter, gas cost cap and daily limit. There is no emergency rotation (removed in V2.1). Every signature it ever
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
  /** Next propose UserOp is included but its execution reverts: the proposal stays half-pending (executeAfter 0). */
  failNextProposeExecution = false;
  /** Next finalize UserOp is included but reverts (e.g. a cancel in the same bundle cleared the proposal): pending cleared, new-key leaf spent. */
  failNextFinalizeExecution = false;
  events: { name: string; I?: Hex; root?: Hex; executeAfter?: number }[] = [];
  /** R4-03: UserOperationEvent logs, as the EntryPoint emits them for every included UserOp. */
  landed: (LandedUserOp & { sender: Address })[] = [];
  balances = new Map<Address, bigint>();
  tokens = new Map<string, bigint>();
  rejectSends = false;
  failNextExecute = false;
  /** When set, chain reads wait on this promise (restore-deadline tests). */
  hangReads: Promise<void> | null = null;
  /** When set, bundler send waits on this promise (exclusive-queue stall tests). */
  hangSend: Promise<void> | null = null;

  private up() { if (this.offline) throw new CoreError("CHAIN", "network down"); }

  async chainId() { this.up(); if (this.hangReads) await this.hangReads; return 19480; }

  async accountState(a: Address): Promise<AccountChainState> {
    this.up();
    if (this.hangReads) await this.hangReads;
    const x = this.accounts.get(getAddress(a));
    return x ? { deployed: true, epoch: x.epoch, root: x.root, I: x.I, leavesUsed: x.leavesUsed, pending: x.pending ? { ...x.pending } : null, gasCostCapWei: x.gasCapWei,
      rotationGasCostCapWei: x.rotationFloorWei === undefined ? null : (x.rotationFloorWei > x.gasCapWei ? x.rotationFloorWei : x.gasCapWei),
      finalizeTried: x.version === "2.4" ? x.finalizeTried : null }
      : { deployed: false, epoch: 0n, root: null, I: null, leavesUsed: 0, pending: null, gasCostCapWei: null };
  }

  async leafUsage(a: Address, epoch: bigint, leaves: number[]) {
    this.up();
    if (this.hangReads) await this.hangReads;
    return leaves.map((q) => (this.nonces.get(getAddress(a) + ":" + nonceKey(epoch, q)) ?? 0n) > 0n);
  }

  /** E-03: like RpcChainReader, a used leaf counts only with a UserOperationEvent of this account on that leaf. */
  async leafUseEvidence(a: Address, epoch: bigint, leaves: number[]): Promise<(Hex | null)[]> {
    const used = await this.leafUsage(a, epoch, leaves);
    return leaves.map((q, i) => {
      if (!used[i]) return null;
      const l = this.landed.find((x) => x.sender === getAddress(a) && x.nonce >> 96n === epoch && ((x.nonce >> 64n) & 0xffffffffn) === BigInt(q));
      return l ? l.userOpHash : null;
    });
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

  async factoryAddress(I: Hex, root: Hex, limit: bigint, salt: bigint, factory: Address = PQ_ACCOUNT_FACTORY) { this.up(); return predictAccountAddress(I, root, limit, salt, factory); }
  async latestTimestamp() { this.up(); return this.now; }
  async spendRoom(a: Address) {
    this.up();
    const x = this.accounts.get(getAddress(a))!;
    return { remainingToday: x.dailyLimit > x.spent ? x.dailyLimit - x.spent : 0n, allowlisted: false };
  }
  /** Test funds: generous by default, so the prefund check passes unless a test overrides them. */
  async accountFunds(a: Address) { this.up(); return { balance: this.balances.get(getAddress(a)) ?? 10n ** 21n, deposit: 0n }; }
  async tokenBalance(a: Address, token: Address) { this.up(); return this.tokens.get(getAddress(a) + ":" + getAddress(token)) ?? 0n; }
  setBalance(a: Address, wei: bigint) { this.balances.set(getAddress(a), wei); }
  setToken(a: Address, token: Address, amount: bigint) { this.tokens.set(getAddress(a) + ":" + getAddress(token), amount); }
  async spendInfo(a: Address) {
    this.up();
    const x = this.accounts.get(getAddress(a))!;
    const pl = x.pendingLimit;
    const eff = pl && pl.executeAfter > 0 && this.now >= pl.executeAfter ? pl.value : x.dailyLimit;
    return {
      dailyLimit: eff,
      remainingToday: eff > x.spent ? eff - x.spent : 0n,
      ...(pl && pl.executeAfter > 0 ? { pendingLimit: pl.value, pendingExecuteAfter: pl.executeAfter } : {}),
    };
  }
  async supportedEntryPoints() { return [] as Address[]; }
  async gasPrice(): Promise<GasPrice> { this.up(); return { maxFeePerGas: this.maxFee, maxPriorityFeePerGas: this.maxFee }; }
  async estimate(): Promise<GasEstimate> { this.up(); return { callGasLimit: 50_000n, verificationGasLimit: 400_000n, preVerificationGas: 60_000n }; }

  async send(op: UserOperationV07): Promise<Hex> {
    this.up();
    if (this.hangSend) await this.hangSend;
    const sender = getAddress(op.sender);
    const hash = userOpHash({ ...op, signature: "0x" }, 19480);
    const sig = hexToBytes(op.signature);
    if (sig.length !== WALLET_SIG_LEN) throw new CoreError("BUNDLER", "AA24 signature length");
    const q = new DataView(sig.buffer, sig.byteOffset).getUint32(0, false);
    let acct = this.accounts.get(sender);
    let deploying = false;
    if (!acct) {
      if (!op.factory || !factoryByAddress(op.factory)) throw new CoreError("BUNDLER", "AA20 account not deployed");
      const [I, root, limit, salt] = decodeFunctionData({ abi: FACTORY_ABI, data: op.factoryData! }).args as [Hex, Hex, bigint, bigint];
      if (predictAccountAddress(I, root, limit, salt, getAddress(op.factory)) !== sender) throw new CoreError("BUNDLER", "AA14 initCode must return sender");
      const version = accountVersionOf(op.factory);
      acct = { epoch: 0n, I: I.toLowerCase() as Hex, root: root.toLowerCase() as Hex, leavesUsed: 0, pending: null, retired: new Set(), dailyLimit: limit, spent: 0n, gasCapWei: 10n ** 16n, delay: 172800, factory: getAddress(op.factory), version, finalizeTried: false };
      deploying = true;
    } else if (op.factory) throw new CoreError("BUNDLER", "AA10 sender already constructed");
    if (op.nonce & ((1n << 64n) - 1n)) throw new CoreError("BUNDLER", "AA24 nonce sequence must be 0");
    if (Number((op.nonce >> 64n) & 0xffffffffn) !== q) throw new CoreError("BUNDLER", "AA24 leaf/nonce mismatch");
    const epoch = op.nonce >> 96n;

    const selector = (op.callData.length >= 10 ? op.callData.slice(0, 10) : "0x") as Hex;
    const len = (op.callData.length - 2) / 2;
    const isPropose = selector === sel("proposeKeyRotation(bytes16,bytes32)");
    const isCancel = selector === sel("cancelKeyRotation()");
    let signer: { I: Hex; root: Hex };
    if (epoch === acct.epoch) {
      if (isCancel) {
        if (len !== 4 || !acct.pending) throw new CoreError("BUNDLER", "AA24 cancel: not exactly 4 bytes or nothing pending");
      } else if (isPropose) {
        if (q < NORMAL_LEAVES || q >= CANCEL_ONLY_LEAVES_START) throw new CoreError("BUNDLER", "AA24 propose outside propose leaves");
        if (len !== 68 || acct.pending) throw new CoreError("BUNDLER", "AA24 propose: wrong length or rotation pending");
        if (!/^0{32}$/.test(op.callData.slice(42, 74))) throw new CoreError("BUNDLER", "AA24 propose: dirty bytes16 padding");
        const nI = ("0x" + op.callData.slice(10, 42)).toLowerCase();
        const nRoot = ("0x" + op.callData.slice(74, 138)).toLowerCase();
        if (/^0x0+$/.test(nI) || /^0x0+$/.test(nRoot) || nRoot === acct.root.toLowerCase() || acct.retired.has(nRoot)) throw new CoreError("BUNDLER", "AA24 propose: InvalidKey");
      } else if (q >= NORMAL_LEAVES || selector === FINALIZE) {
        throw new CoreError("BUNDLER", "AA24 leaf class or finalize with current key");
      }
      signer = acct;
    } else if (epoch === acct.epoch + 1n) {
      if (!acct.pending || acct.pending.executeAfter === 0 || op.callData !== FINALIZE + acct.pending.root.slice(2)) throw new CoreError("BUNDLER", "AA24 pending key may only finalize");
      if (acct.version === "2.4" && q >= NORMAL_LEAVES) throw new CoreError("BUNDLER", "AA24 finalize leaf must be below 1008");
      if (acct.version === "2.4" && acct.finalizeTried) throw new CoreError("BUNDLER", "AA24 finalize already tried");
      if (this.now < acct.pending.executeAfter) throw new CoreError("BUNDLER", "AA22 not due");
      signer = acct.pending;
    } else throw new CoreError("BUNDLER", "AA24 wrong epoch");
    // maxFeePerGas must be non-zero. Checked unconditionally (with or without a paymaster), matching the stricter rule.
    if (op.maxFeePerGas === 0n) throw new CoreError("BUNDLER", "AA23 reverted: zero maxFeePerGas");
    const gas = op.verificationGasLimit + op.callGasLimit + op.preVerificationGas;
    const rotationOp = isPropose || isCancel || epoch === acct.epoch + 1n;
    const deployFloor = deploying && acct.version === "2.4" ? 50_000_000_000_000_000n : 0n;
    const capWei = rotationOp && acct.rotationFloorWei !== undefined && acct.rotationFloorWei > acct.gasCapWei ? acct.rotationFloorWei : (deployFloor > acct.gasCapWei ? deployFloor : acct.gasCapWei);
    if (gas > capWei / op.maxFeePerGas) throw new CoreError("BUNDLER", "AA24 gas cost cap");
    const seenKey = signer.root + ":" + q;
    const prev = this.seen.get(seenKey);
    if (prev !== undefined && prev !== hash) this.reuse.push(seenKey);
    this.seen.set(seenKey, hash);
    const nk = sender + ":" + nonceKey(epoch, q);
    if ((this.nonces.get(nk) ?? 0n) > 0n) throw new CoreError("BUNDLER", "AA25 invalid account nonce");
    if (!lmsVerify({ lmsType: 6, lmotsType: 3, I: hexToBytes(signer.I), root: hexToBytes(signer.root) }, hexToBytes(hash), sig)) throw new CoreError("BUNDLER", "AA24 signature error");
    this.sent.push(op);
    if (this.rejectSends) throw new CoreError("BUNDLER", "simulated send failure");
    if (this.dropNext > 0) { this.dropNext--; return hash; }
    if (deploying) this.accounts.set(sender, acct);
    this.nonces.set(nk, 1n);
    // Validation-time effects (V2.2), after every check passed.
    if (epoch === acct.epoch) acct.leavesUsed += 1;
    if (epoch === acct.epoch && isPropose) {
      acct.pending = { I: ("0x" + op.callData.slice(10, 42)).toLowerCase() as Hex, root: ("0x" + op.callData.slice(74, 138)).toLowerCase() as Hex, executeAfter: 0 };
      acct.finalizeTried = false;
      this.events.push({ name: "KeyRotationRecorded", I: acct.pending.I, root: acct.pending.root });
    } else if (epoch === acct.epoch && isCancel) {
      this.events.push({ name: "KeyRotationCancelled", I: acct.pending!.I, root: acct.pending!.root });
      acct.pending = null;
      acct.finalizeTried = false;
    }
    let success = true, reason: string | undefined;
    const call = len >= 4 ? decodeFunctionData({ abi: ACCOUNT_ABI, data: op.callData }) : { functionName: "", args: [] as unknown[] };
    const activate = (I: Hex, root: Hex, used: number) => { acct!.retired.add(acct!.root.toLowerCase()); acct!.epoch += 1n; acct!.I = I.toLowerCase() as Hex; acct!.root = root.toLowerCase() as Hex; acct!.leavesUsed = used; acct!.pending = null; };
    if (call.functionName === "execute" || call.functionName === "executeBatch") {
      if (this.failNextExecute) { this.failNextExecute = false; success = false; reason = "simulated execute failure"; }
      else if (call.functionName === "execute") {
        const [dest, value, data] = call.args as [Address, bigint, Hex];
        if (getAddress(dest) === getAddress(ENTRYPOINT_V07)) { success = false; reason = "ForbiddenTarget"; }
        else if (getAddress(dest) !== sender && value > 0n) {
          if (acct.spent + value > acct.dailyLimit) { success = false; reason = "DailyLimitExceeded"; }
          else {
            acct.spent += value;
            const fromBal = this.balances.get(sender) ?? 10n ** 21n;
            this.balances.set(sender, fromBal - value);
            this.balances.set(getAddress(dest), (this.balances.get(getAddress(dest)) ?? 0n) + value);
          }
        }
        if (success && typeof data === "string" && data.toLowerCase().startsWith("0xa9059cbb") && data.length >= 138) {
          const to = getAddress(("0x" + data.slice(34, 74)) as Address);
          const amount = BigInt("0x" + data.slice(74, 138));
          const keyFrom = sender + ":" + getAddress(dest);
          if (this.tokens.has(keyFrom)) {
            const have = this.tokens.get(keyFrom) ?? 0n;
            if (have < amount) { success = false; reason = "token balance"; }
            else {
              this.tokens.set(keyFrom, have - amount);
              const keyTo = to + ":" + getAddress(dest);
              this.tokens.set(keyTo, (this.tokens.get(keyTo) ?? 0n) + amount);
            }
          }
        }
      }
    } else if (call.functionName === "proposeKeyRotation") {
      const [I, root] = call.args as [Hex, Hex];
      if (this.failNextProposeExecution) { this.failNextProposeExecution = false; success = false; reason = "out of gas"; }
      else if (!acct.pending || acct.pending.root !== root.toLowerCase() || acct.pending.I !== I.toLowerCase() || acct.pending.executeAfter !== 0) { success = false; reason = "RotationNotRecorded"; }
      else { acct.pending.executeAfter = this.now + acct.delay; this.events.push({ name: "KeyRotationProposed", I: acct.pending.I, root: acct.pending.root, executeAfter: acct.pending.executeAfter }); }
    } else if (call.functionName === "cancelKeyRotation") {
      // validation already cleared it
    } else if (call.functionName === "finalizeKeyRotation") {
      if (acct.version === "2.4") acct.finalizeTried = true;
      if (this.failNextFinalizeExecution) {
        this.failNextFinalizeExecution = false; success = false; reason = "NoPendingRotation";
        if (acct.version !== "2.4") acct.pending = null;
      } else activate(acct.pending!.I, acct.pending!.root, 1);
    } else if (call.functionName === "setDailyLimit") {
      const [newLimit] = call.args as [bigint];
      if (acct.pendingLimit && this.now >= acct.pendingLimit.executeAfter) { acct.dailyLimit = acct.pendingLimit.value; acct.pendingLimit = null; }
      if (newLimit <= acct.dailyLimit) { acct.dailyLimit = newLimit; acct.pendingLimit = null; }
      else { acct.pendingLimit = { value: newLimit, executeAfter: this.now + acct.delay }; }
    } else if (call.functionName === "cancelDailyLimitIncrease") {
      if (acct.pendingLimit && this.now >= acct.pendingLimit.executeAfter) { acct.dailyLimit = acct.pendingLimit.value; acct.pendingLimit = null; }
      if (!acct.pendingLimit) { success = false; reason = "NothingPending"; } else acct.pendingLimit = null;
    } else { success = false; reason = "unsupported in fake"; }
    this.block += 1n;
    this.landed.push({ sender, userOpHash: hash.toLowerCase() as Hex, nonce: op.nonce, success, blockNumber: this.block });
    this.receipts.set(hash, { userOpHash: hash, success, reason, actualGasUsed: 280_000n, actualGasCost: 280_000n * op.maxFeePerGas, txHash: hash, blockNumber: this.block });
    return hash;
  }

  async receipt(h: Hex) { this.up(); return this.receipts.get(h.toLowerCase()) ?? null; }

  async landedUserOps(a: Address): Promise<LandedUserOp[]> {
    this.up();
    return this.landed.filter((l) => l.sender === getAddress(a)).map(({ userOpHash, nonce, success, blockNumber }) => ({ userOpHash, nonce, success, blockNumber }));
  }

  /** Simulate an op signed elsewhere (e.g. another device holding the same key) being included at leaf q. */
  markUsed(a: Address, epoch: bigint, q: number) {
    this.block += 1n;
    this.landed.push({ sender: getAddress(a), userOpHash: ("0x" + "ee".repeat(32)) as Hex, nonce: nonceKey(epoch, q) << 64n, success: true, blockNumber: this.block });
    this.nonces.set(getAddress(a) + ":" + nonceKey(epoch, q), 1n);
    const x = this.accounts.get(getAddress(a));
    if (x && x.epoch === epoch) x.leavesUsed += 1;
  }
}
