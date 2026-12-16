// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

// R5 (PQAccountV2.3): propose, cancel and finalize have their own gas cost cap, max(gasCostCap, 0.05 QMS), so a thief
// who lowers the normal cap to its 0.001 QMS floor cannot block the owner's cancel in a fee spike. Ordinary ops stay
// under the normal cap. Fee exposure from rotation ops is bounded by the leaf classes (8 proposals, 8 cancels).
import {Test} from "forge-std/Test.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";
import {PQAccountV2Factory} from "../src/PQAccountV2Factory.sol";

contract R5RotationGasCapTest is V2TestBase {
    uint48 internal constant FLOOR = 1_000_000;
    uint48 internal constant ROT = 50_000_000;
    string internal constant AA24 = "AA24 signature error";

    function setUp() public {
        setUpV2();
    }

    function gasOp(string memory dir, uint64 epoch, uint256 q, bytes memory cd, uint256 vgl, uint256 cgl, uint256 pvg, uint256 fee)
        internal
        returns (PackedUserOperation memory o)
    {
        o = buildOp(account.nonceFor(epoch, q), cd);
        o.accountGasLimits = bytes32((vgl << 128) | cgl);
        o.preVerificationGas = pvg;
        o.gasFees = bytes32((fee << 128) | fee);
        o.signature = lmsSignDir(dir, q, ep.getUserOpHash(o));
    }

    function proposeCall(bytes16 I, bytes32 root) internal pure returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.proposeKeyRotation, (I, root));
    }

    function cancelCall() internal pure returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.cancelKeyRotation, ());
    }

    function lowerCapOp(uint256 q) internal returns (PackedUserOperation memory) {
        return signedOp(q, abi.encodeCall(PQAccountV2.execute, (address(account), 0, abi.encodeCall(PQAccountV2.setGasCostCap, (FLOOR)))));
    }

    function pendingRoot() internal view returns (bytes32 r) {
        (, r,) = account.pendingKeyRotation();
    }

    function rejected(PackedUserOperation memory o) internal {
        vm.expectRevert(failedOp(AA24));
        submit(o);
    }

    function test_thiefLowersCapToFloor_ownerStillCancelsInFeeSpike() public {
        // thief (holding the key) proposes its own key, then lowers the normal cap to the floor (immediate)
        submit(signedOp(1008, proposeCall(C_I, C_ROOT)));
        submit(lowerCapOp(0));
        assertEq(account.gasCostCapGwei(), FLOOR);
        assertEq(account.rotationGasCostCapGwei(), ROT);
        // fee spike: the wallet's tight cancel (440k gas) at 100 gwei costs 0.044 QMS, 44x the normal cap
        submit(gasOp(KEY_DIR, 0, 1016, cancelCall(), 320_000, 60_000, 60_000, 100 gwei));
        assertEq(pendingRoot(), bytes32(0), "owner cancel passed the rotation cap");
        // and the owner proposes its own key with the wallet's fixed propose limits (570k gas) at 80 gwei
        submit(gasOp(KEY_DIR, 0, 1009, proposeCall(B_I, B_ROOT), 400_000, 100_000, 70_000, 80 gwei));
        assertEq(pendingRoot(), B_ROOT);
    }

    function test_rotationOpsAreStillCappedAt0_05QMS() public {
        submit(lowerCapOp(0));
        rejected(gasOp(KEY_DIR, 0, 1008, proposeCall(B_I, B_ROOT), 400_000, 100_000, 70_000, 88 gwei)); // 0.05016 QMS
        submit(gasOp(KEY_DIR, 0, 1009, proposeCall(B_I, B_ROOT), 400_000, 100_000, 70_000, 87 gwei)); // 0.04959 QMS
        rejected(gasOp(KEY_DIR, 0, 1016, cancelCall(), 320_000, 60_000, 60_000, 114 gwei)); // 0.05016 QMS
        submit(gasOp(KEY_DIR, 0, 1017, cancelCall(), 320_000, 60_000, 60_000, 113 gwei)); // 0.04972 QMS
        assertEq(pendingRoot(), bytes32(0));
    }

    function test_normalOpsStayUnderTheNormalCap() public {
        // default cap 0.01 QMS: a transfer costing 0.02125 QMS is refused although it is under the rotation cap
        rejected(gasOp(KEY_DIR, 0, 1, transferCall(recipient, 1), 450_000, 300_000, 100_000, 25 gwei));
        submit(lowerCapOp(0));
        rejected(gasOp(KEY_DIR, 0, 2, transferCall(recipient, 1), 450_000, 300_000, 100_000, 2 gwei)); // 0.0017 QMS
        // an execute that wraps key management is an ordinary op, not a rotation op
        rejected(gasOp(KEY_DIR, 0, 3, abi.encodeCall(PQAccountV2.execute, (address(account), 0, cancelCall())), 450_000, 300_000, 100_000, 2 gwei));
        submit(gasOp(KEY_DIR, 0, 4, transferCall(recipient, 1), 450_000, 300_000, 100_000, 1 gwei)); // 0.00085 QMS
        assertEq(recipient.balance, 1);
    }

    function test_finalizeUsesTheRotationCap() public {
        submit(signedOp(1008, proposeCall(B_I, B_ROOT)));
        submit(lowerCapOp(0));
        vm.warp(block.timestamp + 48 hours + 1);
        submit(gasOp(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)), 450_000, 150_000, 100_000, 50 gwei));
        assertEq(account.keyEpoch(), 1);
        assertEq(account.lmsRoot(), B_ROOT);
    }

    function test_rotationCapView() public {
        assertEq(account.VERSION(), "2.3");
        assertEq(account.ROTATION_GAS_COST_CAP_GWEI(), ROT);
        assertEq(account.rotationGasCostCapGwei(), ROT);
        vm.startPrank(address(account));
        account.setGasCostCap(100_000_000);
        assertEq(account.rotationGasCostCapGwei(), ROT, "a raise counts only once it matures");
        vm.warp(block.timestamp + 48 hours);
        assertEq(account.rotationGasCostCapGwei(), 100_000_000);
        account.setGasCostCap(FLOOR);
        assertEq(account.rotationGasCostCapGwei(), ROT);
        vm.stopPrank();
    }

    function test_factoryDeploysV23() public {
        PQAccountV2Factory f = new PQAccountV2Factory(IEntryPoint(address(ep)));
        assertEq(f.ACCOUNT_VERSION(), "2.3");
        address predicted = f.getAddress(TEST_I, TEST_ROOT, LIMIT, 7);
        PQAccountV2 a = f.createAccount(TEST_I, TEST_ROOT, LIMIT, 7);
        assertEq(address(a), predicted);
        assertEq(a.VERSION(), "2.3");
        assertEq(a.rotationGasCostCapGwei(), ROT);
        assertEq(a.gasCostCapGwei(), 10_000_000);
    }
}

contract R5RotationGasCapFuzzTest is V2TestBase {
    bytes32 internal constant HN = keccak256("r5 normal");
    bytes32 internal constant HP = keccak256("r5 propose");
    bytes32 internal constant HC = keccak256("r5 cancel");
    bytes internal sigN;
    bytes internal sigP;
    bytes internal sigC;

    function setUp() public {
        setUpV2();
        sigN = lmsSign(9, HN);
        sigP = lmsSign(1008, HP);
        sigC = lmsSign(1016, HC);
    }

    function withGas(uint256 q, bytes memory cd, bytes memory sig, uint64 vgl, uint64 cgl, uint64 pvg, uint64 fee)
        internal
        view
        returns (PackedUserOperation memory o)
    {
        o = buildOp(account.nonceFor(0, q), cd);
        o.accountGasLimits = bytes32((uint256(vgl) << 128) | uint256(cgl));
        o.preVerificationGas = pvg;
        o.gasFees = bytes32((uint256(1) << 128) | uint256(fee));
        o.signature = sig;
    }

    function fits(uint256 gas, uint64 fee, uint256 capGwei) internal pure returns (bool) {
        return fee != 0 && gas <= (capGwei * 1 gwei) / fee;
    }

    /// @dev Rotation ops validate only within the per-field ceilings and the rotation cost cap.
    function rotFits(uint64 vgl, uint64 cgl, uint64 pvg, uint64 fee, uint256 rot) internal view returns (bool) {
        return vgl <= account.ROTATION_MAX_VERIFICATION_GAS() && cgl <= account.ROTATION_MAX_CALL_GAS()
            && pvg <= account.ROTATION_MAX_PRE_VERIFICATION_GAS() && fits(uint256(vgl) + cgl + pvg, fee, rot);
    }

    /// forge-config: default.fuzz.runs = 1000
    function testFuzz_normalVsRotationCap(uint64 vgl, uint64 cgl, uint64 pvg, uint64 fee, uint48 capSel) public {
        uint48 cap = uint48(bound(capSel, 1_000_000, 10_000_000));
        vm.prank(address(account));
        account.setGasCostCap(cap);
        uint256 gas = uint256(vgl) + cgl + pvg;
        uint256 rot = cap > 50_000_000 ? cap : 50_000_000;
        bytes memory propose = abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT));

        uint256 snap = vm.snapshotState();
        assertEq(validate(withGas(1008, propose, sigP, vgl, cgl, pvg, fee), HP), rotFits(vgl, cgl, pvg, fee, rot) ? 0 : 1, "propose");
        vm.revertToState(snap);

        assertEq(validate(withGas(1008, propose, sigP, 400_000, 100_000, 70_000, 1 gwei), HP), 0);
        assertEq(validate(withGas(1016, abi.encodeCall(PQAccountV2.cancelKeyRotation, ()), sigC, vgl, cgl, pvg, fee), HC),
            rotFits(vgl, cgl, pvg, fee, rot) ? 0 : 1, "cancel");
        assertEq(validate(withGas(9, transferCall(recipient, 1), sigN, vgl, cgl, pvg, fee), HN), fits(gas, fee, cap) ? 0 : 1, "normal");
    }
}

/// @dev Acts as the account's EntryPoint (so it models leaf use per class). The thief and the owner hold the same key.
contract R5Handler is Test {
    uint48 internal constant ROT = 50_000_000;
    PQAccountV2 public account;
    bytes16 internal newI;
    bytes32 internal newRoot;
    bytes32[2] internal hashes;
    mapping(bytes32 => bytes) internal sigs;
    uint256[5] internal LEAF = [uint256(5), 1008, 1015, 1016, 1023];

    uint48 public mCap = 10_000_000;
    bool public mPending;
    uint256 public usedNormal;
    uint256 public usedPropose;
    uint256 public usedCancelOnly;
    uint256 public rotOps;
    uint256 public rotCostWei;
    uint256 public violations;
    string public lastViolation;

    constructor(bytes16 I, bytes32 root, bytes16 nI, bytes32 nRoot, bytes32[2] memory h) {
        account = new PQAccountV2(IEntryPoint(address(this)), I, root, 1 ether);
        (newI, newRoot, hashes) = (nI, nRoot, h);
    }

    function setSig(uint256 li, uint256 hi, bytes calldata sig) external {
        sigs[keccak256(abi.encode(li, hi))] = sig;
    }

    function violate(string memory why) internal {
        violations++;
        lastViolation = why;
    }

    function rotCap() public view returns (uint256) {
        return mCap > ROT ? mCap : ROT;
    }

    function fits(uint256 gas, uint256 fee, uint256 capGwei) internal pure returns (bool) {
        return fee != 0 && gas <= (capGwei * 1 gwei) / fee;
    }

    function cls(uint256 li) internal pure returns (uint8) {
        return li == 0 ? 0 : (li <= 2 ? 1 : 2);
    }

    function hasLeaf(uint8 c) internal view returns (bool) {
        return c == 0 ? usedNormal < 1008 : (c == 1 ? usedPropose < 8 : usedCancelOnly < 8);
    }

    function spendLeaf(uint8 c) internal {
        if (c == 0) usedNormal++;
        else if (c == 1) usedPropose++;
        else usedCancelOnly++;
    }

    function mkOp(uint256 li, uint256 hi, bytes memory cd, uint256 gas, uint256 fee) internal view returns (PackedUserOperation memory o) {
        o.sender = address(account);
        o.nonce = account.nonceFor(0, LEAF[li]);
        o.callData = cd;
        o.accountGasLimits = bytes32(((gas - 160_000) << 128) | uint256(100_000));
        o.preVerificationGas = 60_000;
        o.gasFees = bytes32((fee << 128) | fee);
        o.signature = sigs[keccak256(abi.encode(li, hi))];
    }

    function lowerCap(uint256 x) external {
        uint48 v = uint48(bound(x, 1_000_000, mCap));
        account.setGasCostCap(v);
        mCap = v;
        if (account.gasCostCapGwei() != mCap) violate("cap view differs from model");
        if (account.rotationGasCostCapGwei() != rotCap()) violate("rotation cap view differs from model");
    }

    function propose(uint256 li, uint256 hi, uint256 gasSel, uint256 feeSel) external {
        li %= 5;
        hi %= 2;
        uint8 c = cls(li);
        if (!hasLeaf(c)) return;
        uint256 gas = bound(gasSel, 400_000, 760_000); // verification <= 600k, within the rotation ceilings
        uint256 fee = bound(feeSel, 0.1 gwei, 200 gwei);
        bool expectOk = c == 1 && !mPending && fits(gas, fee, rotCap());
        uint256 vd = account.validateUserOp(mkOp(li, hi, abi.encodeCall(PQAccountV2.proposeKeyRotation, (newI, newRoot)), gas, fee), hashes[hi], 0);
        if (vd != 0) {
            if (expectOk) violate("valid proposal rejected");
            return;
        }
        if (!expectOk) violate("bad proposal validated");
        spendLeaf(c);
        mPending = true;
        rotOps++;
        rotCostWei += gas * fee;
        account.proposeKeyRotation(newI, newRoot);
    }

    function cancel(uint256 li, uint256 hi, uint256 gasSel, uint256 feeSel) external {
        li %= 5;
        hi %= 2;
        uint8 c = cls(li);
        if (!hasLeaf(c)) return;
        uint256 gas = bound(gasSel, 400_000, 760_000); // verification <= 600k, within the rotation ceilings
        uint256 fee = bound(feeSel, 0.1 gwei, 200 gwei);
        bool expectOk = mPending && fits(gas, fee, rotCap());
        uint256 vd = account.validateUserOp(mkOp(li, hi, abi.encodeCall(PQAccountV2.cancelKeyRotation, ()), gas, fee), hashes[hi], 0);
        if (vd != 0) {
            if (expectOk) violate("valid cancel rejected");
            return;
        }
        if (!expectOk) violate("bad cancel validated");
        spendLeaf(c);
        mPending = false;
        rotOps++;
        rotCostWei += gas * fee;
    }

    /// @dev An ordinary op (as a thief would use to burn leaves) at any fee: valid only on a normal leaf under the normal cap.
    function burn(uint256 li, uint256 hi, uint256 gasSel, uint256 feeSel) external {
        li %= 5;
        hi %= 2;
        uint8 c = cls(li);
        if (!hasLeaf(c)) return;
        uint256 gas = bound(gasSel, 400_000, 1_500_000);
        uint256 fee = bound(feeSel, 0.1 gwei, 200 gwei);
        bool expectOk = c == 0 && fits(gas, fee, mCap);
        uint256 vd = account.validateUserOp(mkOp(li, hi, abi.encodeCall(PQAccountV2.execute, (address(0xdead), 0, "")), gas, fee), hashes[hi], 0);
        if (vd == 0) {
            if (!expectOk) violate("ordinary op validated over the normal cap or on a reserved leaf");
            spendLeaf(c);
        } else if (expectOk) {
            violate("ordinary op under the normal cap rejected");
        }
    }

    /// @dev The thief's best move against the reserve: cancel on a cancel-only leaf, then propose again, at a spike fee.
    function thiefCycle(uint256 hi, uint256 feeSel) external {
        if (mPending) this.cancel(3, hi, 440_000, feeSel);
        this.propose(1, hi, 570_000, feeSel);
    }

    /// @dev While pending, the owner's tight cancel at 100 gwei (0.044 QMS) validates whatever the normal cap is.
    function probeSpikeCancel() external returns (bool pending, uint256 vd) {
        pending = mPending;
        if (pending) vd = account.validateUserOp(mkOp(3, 0, abi.encodeCall(PQAccountV2.cancelKeyRotation, ()), 440_000, 100 gwei), hashes[0], 0);
    }

    /// @dev One wei of fee above each cap never validates: an ordinary op over the normal cap, a cancel over the rotation cap.
    function probeOverCap() external returns (uint256 vdNormal, bool pending, uint256 vdCancel) {
        uint256 feeN = (uint256(mCap) * 1 gwei) / 850_000 + 1;
        vdNormal = account.validateUserOp(mkOp(0, 0, abi.encodeCall(PQAccountV2.execute, (address(0xdead), 0, "")), 850_000, feeN), hashes[0], 0);
        pending = mPending;
        if (pending) {
            uint256 feeC = (rotCap() * 1 gwei) / 440_000 + 1;
            vdCancel = account.validateUserOp(mkOp(3, 0, abi.encodeCall(PQAccountV2.cancelKeyRotation, ()), 440_000, feeC), hashes[0], 0);
        }
    }
}

contract R5RotationGasCapInvariantTest is V2TestBase {
    R5Handler internal handler;

    function setUp() public {
        vm.warp(T0);
        bytes32[2] memory h = [keccak256("r5 inv 0"), keccak256("r5 inv 1")];
        handler = new R5Handler(TEST_I, TEST_ROOT, B_I, B_ROOT, h);
        uint256[5] memory leaves = [uint256(5), 1008, 1015, 1016, 1023];
        for (uint256 li = 0; li < 5; li++) {
            for (uint256 hi = 0; hi < 2; hi++) handler.setSig(li, hi, lmsSign(leaves[li], h[hi]));
        }
        bytes4[] memory selectors = new bytes4[](9);
        selectors[0] = R5Handler.lowerCap.selector;
        selectors[1] = R5Handler.propose.selector;
        selectors[2] = R5Handler.propose.selector;
        selectors[3] = R5Handler.cancel.selector;
        selectors[4] = R5Handler.cancel.selector;
        selectors[5] = R5Handler.burn.selector;
        selectors[6] = R5Handler.burn.selector;
        selectors[7] = R5Handler.thiefCycle.selector;
        selectors[8] = R5Handler.thiefCycle.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 64
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_capModelHolds() public view {
        assertEq(handler.violations(), 0, handler.lastViolation());
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 64
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_leafReservationAndFeeExposureBounded() public view {
        assertLe(handler.usedPropose(), 8, "more than 8 proposals in one epoch");
        assertLe(handler.usedCancelOnly(), 8);
        assertLe(handler.rotOps(), 16, "more than 16 rotation ops in one epoch");
        assertLe(handler.rotCostWei(), 16 * uint256(50_000_000) * 1 gwei, "rotation fee exposure above 16 x 0.05 QMS");
        if (handler.mPending()) assertLt(handler.usedCancelOnly(), 8, "pending rotation with every cancel-only leaf spent");
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 64
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_loweredCapNeverBlocksSpikeCancel() public {
        uint256 snap = vm.snapshotState();
        (bool pending, uint256 vd) = handler.probeSpikeCancel();
        vm.revertToState(snap);
        if (pending) assertEq(vd, 0, "owner cancel at 100 gwei blocked");
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 64
    /// forge-config: default.invariant.fail-on-revert = true
    function invariant_capsAreUpperBounds() public {
        uint256 snap = vm.snapshotState();
        (uint256 vdNormal, bool pending, uint256 vdCancel) = handler.probeOverCap();
        vm.revertToState(snap);
        assertEq(vdNormal, 1, "ordinary op over the normal cap validated");
        if (pending) assertEq(vdCancel, 1, "cancel over the rotation cap validated");
    }
}
