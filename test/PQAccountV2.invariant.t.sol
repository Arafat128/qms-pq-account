// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {Test} from "forge-std/Test.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";

/// @dev Acts as the account's EntryPoint and keeps an independent model of what the account must allow.
///      Every action compares the account's behaviour with the model and records any mismatch.
contract V2Handler is Test {
    uint256 internal constant DELAY = 48 hours;
    uint256 internal constant NORMAL_LEAF = 5;

    PQAccountV2 public account;
    bytes16[3] internal keyI;
    bytes32[3] internal keyRoot;
    bytes32[2] internal hashes;
    mapping(bytes32 => bytes) internal sigs;
    address[3] internal recipients;

    // model: spending
    uint128 public mLimit = 1 ether;
    uint128 internal mPendingLimit;
    uint48 internal mPendingLimitAfter;
    mapping(address => bool) internal mAllowed;
    mapping(address => uint48) internal mAllowAfter;
    mapping(uint256 => uint256) public outflow;

    // model: keys
    uint8 public mActive;
    uint64 public mEpoch;
    uint16 public mUsed;
    uint8 public mPending; // key index + 1, 0 = none
    uint48 public mPendingAfter;
    /// R5: one included finalize per proposal; a later finalize of the same proposal is rejected in validation.
    bool internal mFinalizeTried;
    bool[3] internal mRetired;

    uint256 public violations;
    string public lastViolation;
    uint256 public successfulSpends;
    uint256 public successfulRotations;
    uint256 public acceptedSignatures;

    constructor(bytes16[3] memory I, bytes32[3] memory root, bytes32[2] memory h) {
        keyI = I;
        keyRoot = root;
        hashes = h;
        account = new PQAccountV2(IEntryPoint(address(this)), I[0], root[0], 1 ether);
        vm.deal(address(account), 1e30);
        recipients = [makeAddr("r0"), makeAddr("r1"), makeAddr("r2")];
    }

    function setSig(uint256 k, uint256 leafIdx, uint256 hashIdx, bytes calldata sig) external {
        sigs[keccak256(abi.encode(k, leafIdx, hashIdx))] = sig;
    }

    // ------------------------------------------------ model helpers

    function effLimit() public view returns (uint128) {
        return mPendingLimitAfter != 0 && block.timestamp >= mPendingLimitAfter ? mPendingLimit : mLimit;
    }

    function allowedNow(address r) public view returns (bool) {
        return mAllowed[r] || (mAllowAfter[r] != 0 && block.timestamp >= mAllowAfter[r]);
    }

    function activeRoot() external view returns (bytes32) {
        return keyRoot[mActive];
    }

    function pendingRoot() external view returns (bytes32) {
        return mPending == 0 ? bytes32(0) : keyRoot[mPending - 1];
    }

    function violate(string memory why) internal {
        violations++;
        lastViolation = why;
    }

    function op(uint256 nonce, bytes memory callData, bytes memory sig) internal view returns (PackedUserOperation memory o) {
        o.sender = address(account);
        o.nonce = nonce;
        o.callData = callData;
        o.accountGasLimits = bytes32((uint256(450_000) << 128) | uint256(150_000));
        o.preVerificationGas = 100_000;
        o.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(2 gwei));
        o.signature = sig;
    }

    // ------------------------------------------------ actions

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 3 days));
    }

    function spend(uint256 rs, uint256 amount) external {
        address r = recipients[rs % 3];
        amount = bound(amount, 0, 2 ether);
        bool allowed = allowedNow(r);
        uint256 period = block.timestamp / 1 days;
        bool expectOk = amount == 0 || allowed || outflow[period] + amount <= effLimit();
        uint256 before = r.balance;
        try account.execute(r, amount, "") {
            if (!expectOk) violate("spend over the limit succeeded");
            uint256 delta = r.balance - before;
            if (!allowed && delta > 0) {
                outflow[period] += delta;
                if (outflow[period] > effLimit()) {
                    violate(string.concat("outflow above the limit: outflow ", vm.toString(outflow[period]), " limit ",
                        vm.toString(effLimit()), " amount ", vm.toString(amount), " expectOk ", expectOk ? "1" : "0",
                        " acctSpent ", vm.toString(account.spentToday()), " acctLimit ", vm.toString(account.dailyLimit())));
                }
            }
            if (delta > 0) successfulSpends++;
        } catch {
            if (expectOk) violate("spend within the limit failed");
        }
    }

    function setLimit(uint256 x) external {
        uint128 v = uint128(bound(x, 0, 3 ether));
        if (mPendingLimitAfter != 0 && block.timestamp >= mPendingLimitAfter) {
            (mLimit, mPendingLimit, mPendingLimitAfter) = (mPendingLimit, 0, 0);
        }
        if (v <= mLimit) {
            (mLimit, mPendingLimit, mPendingLimitAfter) = (v, 0, 0);
        } else {
            (mPendingLimit, mPendingLimitAfter) = (v, uint48(block.timestamp + DELAY));
        }
        account.setDailyLimit(v);
        if (account.dailyLimit() != effLimit()) violate("limit view differs from model");
    }

    function cancelLimit() external {
        if (mPendingLimitAfter != 0 && block.timestamp >= mPendingLimitAfter) {
            (mLimit, mPendingLimit, mPendingLimitAfter) = (mPendingLimit, 0, 0);
        }
        bool expectOk = mPendingLimitAfter != 0;
        try account.cancelDailyLimitIncrease() {
            if (!expectOk) violate("cancel without pending succeeded");
            (mPendingLimit, mPendingLimitAfter) = (0, 0);
        } catch {
            if (expectOk) violate("cancel of a pending raise failed");
        }
    }

    function allow(uint256 rs, bool add) external {
        address r = recipients[rs % 3];
        if (add) {
            if (!allowedNow(r)) (mAllowed[r], mAllowAfter[r]) = (false, uint48(block.timestamp + DELAY));
        } else {
            (mAllowed[r], mAllowAfter[r]) = (false, 0);
        }
        account.setAllowlisted(r, add);
        if (account.isAllowlisted(r) != allowedNow(r)) violate("allowlist view differs from model");
    }

    // ------------------------------------------------ key management, with leaf budgets
    // The handler is the EntryPoint, so it models the EntryPoint's nonce map per leaf class instead: an op is only
    // submitted while its class still has an unused leaf, and a validated op spends one. Signatures exist for a
    // representative leaf at each class boundary.

    uint256 internal constant PROPOSE_CAP = 8;
    uint256 internal constant CANCEL_CAP = 8;
    uint256 internal constant NORMAL_CAP = 1008;
    uint256[5] internal LEAF = [uint256(5), 1008, 1015, 1016, 1023];

    uint256 public usedNormal;
    uint256 public usedPropose;
    uint256 public usedCancelOnly;

    function leafClass(uint256 li) internal pure returns (uint8) {
        return li == 0 ? 0 : (li <= 2 ? 1 : 2);
    }

    function hasLeaf(uint8 cls) internal view returns (bool) {
        return cls == 0 ? usedNormal < NORMAL_CAP : (cls == 1 ? usedPropose < PROPOSE_CAP : usedCancelOnly < CANCEL_CAP);
    }

    function spendLeaf(uint8 cls) internal {
        if (cls == 0) usedNormal++;
        else if (cls == 1) usedPropose++;
        else usedCancelOnly++;
        mUsed++;
    }

    function activeOp(uint256 li, uint256 hi, bytes memory callData) internal view returns (PackedUserOperation memory) {
        return op(account.nonceFor(mEpoch, LEAF[li]), callData, sigs[keccak256(abi.encode(uint256(mActive), li, hi))]);
    }

    function propose(uint256 ks, uint256 li, uint256 hi, bool exec) external {
        uint8 k = uint8(ks % 3);
        li %= 5;
        hi %= 2;
        uint8 cls = leafClass(li);
        if (!hasLeaf(cls)) return;
        bool expectOk = cls == 1 && mPending == 0 && k != mActive && !mRetired[k];
        uint256 vd = account.validateUserOp(activeOp(li, hi, abi.encodeCall(PQAccountV2.proposeKeyRotation, (keyI[k], keyRoot[k]))), hashes[hi], 0);
        if (vd != 0) {
            if (expectOk) violate("valid proposal rejected");
            return;
        }
        if (!expectOk) violate("bad proposal validated");
        spendLeaf(cls);
        (mPending, mPendingAfter) = (k + 1, 0);
        mFinalizeTried = false;
        // exec = false models an execution phase that never ran (for example out of gas)
        if (exec) {
            account.proposeKeyRotation(keyI[k], keyRoot[k]);
            mPendingAfter = uint48(block.timestamp + DELAY);
        }
    }

    function cancel(uint256 li, uint256 hi, bool exec) external {
        li %= 5;
        hi %= 2;
        uint8 cls = leafClass(li);
        if (!hasLeaf(cls)) return;
        bool expectOk = mPending != 0;
        uint256 vd = account.validateUserOp(activeOp(li, hi, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())), hashes[hi], 0);
        if (vd != 0) {
            if (expectOk) violate("cancel of a pending rotation rejected");
            return;
        }
        if (!expectOk) violate("cancel without pending validated");
        spendLeaf(cls);
        (mPending, mPendingAfter) = (0, 0);
        mFinalizeTried = false;
        if (exec) account.cancelKeyRotation();
    }

    /// @dev The thief's best move against the reserve: cancel on a cancel-only leaf, then propose again.
    function thiefCycle(uint256 ks, uint256 hi) external {
        if (mPending != 0) this.cancel(3, hi, true);
        this.propose(ks, 1, hi, true);
        if (usedCancelOnly > maxCancelOnlyUsed) maxCancelOnlyUsed = usedCancelOnly;
    }

    uint256 public maxCancelOnlyUsed;

    /// @dev Any other call, as a thief would use to burn leaves.
    function burn(uint256 li, uint256 hi) external {
        li %= 5;
        hi %= 2;
        uint8 cls = leafClass(li);
        if (!hasLeaf(cls)) return;
        uint256 vd = account.validateUserOp(activeOp(li, hi, abi.encodeCall(PQAccountV2.execute, (recipients[0], 0, ""))), hashes[hi], 0);
        if (vd == 0) {
            if (cls != 0) violate("non-management op validated on a reserved leaf");
            spendLeaf(cls);
        } else if (cls == 0) {
            violate("normal op rejected");
        }
    }

    /// @dev Jumps to every normal leaf spent (a long burn, modelled; only the counter moves on chain).
    function exhaustNormal() external {
        if (usedNormal >= NORMAL_CAP) return;
        mUsed += uint16(NORMAL_CAP - usedNormal);
        usedNormal = NORMAL_CAP;
        uint256 v = uint256(vm.load(address(account), bytes32(0)));
        v = (v & ~(uint256(0xffff) << 192)) | (uint256(mUsed) << 192);
        vm.store(address(account), bytes32(0), bytes32(v));
    }

    function finalize(uint256 ks) external {
        uint8 k = uint8(ks % 3);
        bool expectOk = mPending == k + 1 && mPendingAfter != 0 && block.timestamp >= mPendingAfter;
        try account.finalizeKeyRotation(keyRoot[k]) {
            if (!expectOk) violate("finalize accepted when it must not be");
            if (block.timestamp < mPendingAfter) violate("rotation took effect early");
            mRetired[mActive] = true;
            (mActive, mEpoch, mUsed, mPending, mPendingAfter) = (k, mEpoch + 1, 1, 0, 0);
            mFinalizeTried = false;
            (usedNormal, usedPropose, usedCancelOnly) = (1, 0, 0);
            successfulRotations++;
        } catch {
            if (expectOk) violate("finalize rejected after the delay");
        }
    }

    /// @dev QMS-01: there is no immediate rotation, however many leaves are used.
    function immediateRotation(uint256 ks) external {
        uint8 k = uint8(ks % 3);
        (bool ok,) = address(account).call(abi.encodeWithSignature("rotateKeyEmergency(bytes16,bytes32)", keyI[k], keyRoot[k]));
        if (ok) violate("immediate rotation accepted");
    }

    /// @dev QMS-01 / R-02: a zero maxFeePerGas never validates, with or without a paymaster.
    function zeroFeeOp(uint256 li, uint256 hi, bool paymaster) external {
        li %= 5;
        hi %= 2;
        bytes memory callData = li == 0
            ? abi.encodeCall(PQAccountV2.execute, (recipients[0], 1, ""))
            : abi.encodeCall(PQAccountV2.cancelKeyRotation, ());
        PackedUserOperation memory o = activeOp(li, hi, callData);
        o.gasFees = bytes32(uint256(1 gwei) << 128);
        if (paymaster) o.paymasterAndData = abi.encodePacked(address(0xbeef), uint128(100_000), uint128(100_000));
        if (account.validateUserOp(o, hashes[hi], 0) != 1) violate("zero-fee op validated");
    }

    /// @dev Signature from key k at leaf class li over hash hi, presented with hash hUsed, at an epoch offset, for a
    ///      transfer or a finalize, optionally tampered. Key management has its own actions above.
    function validateOp(uint256 ks, uint256 li, uint256 hi, uint256 hUsed, uint256 epochOff, uint256 sel, uint256 m)
        external
    {
        uint8 k = ks % 4 == 0 ? uint8((ks / 4) % 3) : (ks % 4 == 1 && mPending != 0 ? mPending - 1 : mActive);
        li %= 5;
        hi %= 2;
        hUsed = hUsed % 4 == 0 ? 1 - hi : hi;
        epochOff = k == mActive ? (epochOff % 4 == 3 ? 1 + (epochOff / 4) % 2 : 0) : (epochOff % 4 == 3 ? 0 : 1);
        bool fin = sel % 2 == 1;
        bool sigOk = m % 4 != 0 && hi == hUsed;
        bool currentOk = epochOff == 0 && k == mActive && sigOk && !fin && leafClass(li) == 0;
        if (currentOk && !hasLeaf(0)) return;
        uint256 vd = _validateTampered(k, li, hi, hUsed, epochOff, fin, m % 4 == 0);
        if (currentOk) {
            if (vd != 0) violate("valid op from the active key rejected");
            spendLeaf(0);
            acceptedSignatures++;
        } else if (epochOff == 1 && mPending == k + 1 && mPendingAfter != 0 && sigOk && fin && LEAF[li] >= NORMAL_CAP) {
            // PQC-01: finalization must not consume a reserved proposal or cancellation leaf.
            if (vd != 1) violate("finalize validated on a reserved leaf");
        } else if (epochOff == 1 && mPending == k + 1 && mPendingAfter != 0 && sigOk && fin && mFinalizeTried) {
            // R5: only the first finalize of a proposal validates; a later one must be rejected.
            if (vd != 1) violate("second finalize of the same proposal validated");
        } else if (epochOff == 1 && mPending == k + 1 && mPendingAfter != 0 && sigOk && fin) {
            if (uint160(vd) != 0) violate("pending key activation rejected");
            else mFinalizeTried = true;
            if (uint48(vd >> 208) < mPendingAfter) violate("pending key valid before executeAfter");
            if (uint48(vd >> 160) != 0) violate("unexpected validUntil");
            acceptedSignatures++;
        } else if (vd != 1) {
            violate("signature accepted that must fail");
        }
    }

    function _validateTampered(uint8 k, uint256 li, uint256 hi, uint256 hUsed, uint256 epochOff, bool fin, bool mutate)
        internal
        returns (uint256)
    {
        bytes memory sig = bytes.concat(sigs[keccak256(abi.encode(uint256(k), li, hi))]);
        if (mutate) sig[100] ^= 0x01;
        bytes memory callData = fin
            ? abi.encodeCall(PQAccountV2.finalizeKeyRotation, (keyRoot[k]))
            : abi.encodeCall(PQAccountV2.execute, (recipients[0], 1, ""));
        return account.validateUserOp(op(account.nonceFor(mEpoch + uint64(epochOff), LEAF[li]), callData, sig), hashes[hUsed], 0);
    }

    /// @dev R-01: while a rotation is pending, an unused cancel-only leaf remains and it validates a cancel.
    function probeCancel() external returns (bool pending, uint256 cancelUsed, uint256 vd) {
        pending = mPending != 0;
        cancelUsed = usedCancelOnly;
        if (pending) vd = account.validateUserOp(activeOp(3, 0, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())), hashes[0], 0);
    }

    /// @dev With nothing pending, a propose leaf left and a usable key, the active key can propose it.
    function probePropose() external returns (bool applicable, uint256 vd) {
        if (mPending != 0 || usedPropose >= PROPOSE_CAP) return (false, 0);
        for (uint8 k = 0; k < 3; k++) {
            if (k == mActive || mRetired[k]) continue;
            applicable = true;
            vd = account.validateUserOp(activeOp(1, 0, abi.encodeCall(PQAccountV2.proposeKeyRotation, (keyI[k], keyRoot[k]))), hashes[0], 0);
            return (applicable, vd);
        }
    }
}

contract PQAccountV2InvariantTest is V2TestBase {
    V2Handler internal handler;

    function setUp() public {
        vm.warp(T0);
        bytes16[3] memory I = [TEST_I, B_I, C_I];
        bytes32[3] memory root = [TEST_ROOT, B_ROOT, C_ROOT];
        bytes32[2] memory h = [keccak256("inv hash 0"), keccak256("inv hash 1")];
        handler = new V2Handler(I, root, h);
        string[3] memory dirs = [KEY_DIR, KEY_B, KEY_C];
        uint256[5] memory leaves = [uint256(5), 1008, 1015, 1016, 1023];
        for (uint256 k = 0; k < 3; k++) {
            for (uint256 li = 0; li < 5; li++) {
                for (uint256 hi = 0; hi < 2; hi++) handler.setSig(k, li, hi, lmsSignDir(dirs[k], leaves[li], h[hi]));
            }
        }
        bytes4[] memory selectors = new bytes4[](21);
        selectors[0] = V2Handler.warp.selector;
        selectors[1] = V2Handler.spend.selector;
        selectors[2] = V2Handler.setLimit.selector;
        selectors[3] = V2Handler.cancelLimit.selector;
        selectors[4] = V2Handler.allow.selector;
        selectors[5] = V2Handler.propose.selector;
        selectors[6] = V2Handler.propose.selector;
        selectors[7] = V2Handler.cancel.selector;
        selectors[8] = V2Handler.cancel.selector;
        selectors[9] = V2Handler.finalize.selector;
        selectors[10] = V2Handler.immediateRotation.selector;
        selectors[11] = V2Handler.validateOp.selector;
        selectors[12] = V2Handler.validateOp.selector;
        selectors[13] = V2Handler.zeroFeeOp.selector;
        selectors[14] = V2Handler.burn.selector;
        selectors[15] = V2Handler.burn.selector;
        selectors[16] = V2Handler.exhaustNormal.selector;
        selectors[17] = V2Handler.warp.selector;
        selectors[18] = V2Handler.thiefCycle.selector;
        selectors[19] = V2Handler.thiefCycle.selector;
        selectors[20] = V2Handler.thiefCycle.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 64
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_modelHolds() public view {
        assertEq(handler.violations(), 0, handler.lastViolation());
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 64
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_keyStateMatchesModel() public view {
        PQAccountV2 a = handler.account();
        assertEq(a.keyEpoch(), handler.mEpoch());
        assertEq(a.lmsRoot(), handler.activeRoot());
        assertEq(a.leavesUsed(), handler.mUsed());
        (, bytes32 pRoot, uint48 pAfter) = a.pendingKeyRotation();
        assertEq(pRoot, handler.pendingRoot());
        assertEq(pAfter, handler.mPendingAfter());
        assertEq(a.dailyLimit(), handler.effLimit());
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 64
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_spentTodayNeverAboveOutflowModel() public view {
        PQAccountV2 a = handler.account();
        assertEq(a.spentToday(), handler.outflow(block.timestamp / 1 days));
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 64
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_activeKeyCanAlwaysManageItself() public {
        uint256 snap = vm.snapshotState();
        (bool applicable, uint256 vd) = handler.probePropose();
        vm.revertToState(snap);
        if (applicable) assertEq(vd, 0, "active key cannot propose with a propose leaf left");
    }

    /// forge-config: default.invariant.runs = 256
    /// forge-config: default.invariant.depth = 64
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_pendingRotationAlwaysCancellable() public {
        uint256 snap = vm.snapshotState();
        (bool pending, uint256 cancelUsed, uint256 vd) = handler.probeCancel();
        vm.revertToState(snap);
        if (handler.maxCancelOnlyUsed() >= 7) emit log("reached 7 cancel-only leaves spent");
        if (pending) {
            assertLt(cancelUsed, 8, "pending rotation with every cancel-only leaf spent");
            assertEq(vd, 0, "pending rotation cannot be cancelled");
        }
    }

}
