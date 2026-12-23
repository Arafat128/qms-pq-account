// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {EntryPoint} from "account-abstraction/core/EntryPoint.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";
import {PQAccountV2Factory} from "../src/PQAccountV2Factory.sol";

contract PQAccountV2Test is V2TestBase {
    address internal other = makeAddr("other");

    function setUp() public {
        setUpV2();
    }

    function asEP() internal {
        vm.prank(address(ep));
    }

    // ------------------------------------------------------------ execution

    function test_validTransferExecutes() public {
        submit(signedOp(0, transferCall(recipient, 0.5 ether)));
        assertEq(recipient.balance, 0.5 ether);
        assertEq(account.leavesUsed(), 1);
        assertEq(account.spentToday(), 0.5 ether);
        assertEq(ep.getNonce(address(account), uint192(account.nonceFor(0, 0) >> 64)), 1);
    }

    function test_executeBatch() public {
        address[] memory dest = new address[](2);
        uint256[] memory value = new uint256[](2);
        bytes[] memory data = new bytes[](2);
        (dest[0], dest[1], value[0], value[1]) = (recipient, other, 0.1 ether, 0.2 ether);
        submit(signedOp(0, abi.encodeCall(PQAccountV2.executeBatch, (dest, value, data))));
        assertEq(recipient.balance, 0.1 ether);
        assertEq(other.balance, 0.2 ether);
        assertEq(account.spentToday(), 0.3 ether);
    }

    function test_executeBatchLengthMismatch() public {
        address[] memory dest = new address[](2);
        uint256[] memory value = new uint256[](1);
        bytes[] memory data = new bytes[](2);
        asEP();
        vm.expectRevert(PQAccountV2.LengthMismatch.selector);
        account.executeBatch(dest, value, data);
    }

    function test_batchIsAtomic() public {
        address[] memory dest = new address[](2);
        uint256[] memory value = new uint256[](2);
        bytes[] memory data = new bytes[](2);
        (dest[0], dest[1], value[0], value[1]) = (recipient, other, 0.5 ether, 0.6 ether);
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.DailyLimitExceeded.selector, 1 ether, 1.1 ether));
        account.executeBatch(dest, value, data);
        assertEq(recipient.balance, 0);
    }

    function test_accessControl() public {
        vm.expectRevert(PQAccountV2.NotEntryPoint.selector);
        account.execute(recipient, 1, "");
        vm.expectRevert(PQAccountV2.NotEntryPoint.selector);
        account.executeBatch(new address[](0), new uint256[](0), new bytes[](0));
        vm.expectRevert(PQAccountV2.NotEntryPoint.selector);
        account.finalizeKeyRotation(B_ROOT);
        vm.expectRevert(PQAccountV2.NotEntryPoint.selector);
        account.proposeKeyRotation(B_I, B_ROOT);
        vm.expectRevert(PQAccountV2.NotEntryPoint.selector);
        account.cancelKeyRotation();
        PackedUserOperation memory op;
        vm.expectRevert(PQAccountV2.NotEntryPoint.selector);
        account.validateUserOp(op, bytes32(0), 0);

        bytes[] memory calls = new bytes[](11);
        calls[0] = abi.encodeCall(PQAccountV2.setDailyLimit, (0));
        calls[1] = abi.encodeCall(PQAccountV2.cancelDailyLimitIncrease, ());
        calls[2] = abi.encodeCall(PQAccountV2.setGasCostCap, (2_000_000));
        calls[3] = abi.encodeCall(PQAccountV2.cancelGasCostCapIncrease, ());
        calls[4] = abi.encodeCall(PQAccountV2.setSecurityDelay, (3 days));
        calls[5] = abi.encodeCall(PQAccountV2.cancelSecurityDelayDecrease, ());
        calls[6] = abi.encodeCall(PQAccountV2.setAllowlisted, (recipient, true));
        calls[7] = abi.encodeCall(PQAccountV2.addDeposit, (1));
        calls[8] = abi.encodeCall(PQAccountV2.withdrawDepositTo, (payable(recipient), 1));
        calls[9] = abi.encodeCall(PQAccountV2.setTokenDailyLimit, (other, 1));
        calls[10] = abi.encodeCall(PQAccountV2.cancelTokenDailyLimitIncrease, (other));
        for (uint256 i = 0; i < calls.length; i++) {
            vm.prank(other);
            (bool ok, bytes memory ret) = address(account).call(calls[i]);
            assertFalse(ok);
            assertEq(bytes4(ret), PQAccountV2.NotAuthorized.selector);
        }
    }

    function test_entryPointIsNotACallTarget() public {
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.ForbiddenTarget.selector, address(ep)));
        account.execute(address(ep), 0, abi.encodeWithSignature("withdrawTo(address,uint256)", other, 1));
    }

    function test_selfCallCannotReachExecuteOrFinalize() public {
        // key management is reachable only as a UserOp's own callData, never through execute
        asEP();
        vm.expectRevert(PQAccountV2.NotEntryPoint.selector);
        account.execute(address(account), 0, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT)));
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        asEP();
        vm.expectRevert(PQAccountV2.NotEntryPoint.selector);
        account.execute(address(account), 0, abi.encodeCall(PQAccountV2.cancelKeyRotation, ()));
        vm.warp(block.timestamp + 3 days);
        asEP();
        vm.expectRevert(PQAccountV2.NotEntryPoint.selector);
        account.execute(address(account), 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)));
        asEP();
        vm.expectRevert(PQAccountV2.NotEntryPoint.selector);
        account.execute(address(account), 0, transferCall(recipient, 1));
    }

    function test_receivesTokensAndNative() public {
        assertTrue(account.supportsInterface(type(IERC721Receiver).interfaceId));
        assertTrue(account.supportsInterface(0x01ffc9a7));
        assertFalse(account.supportsInterface(0xffffffff));
        assertEq(account.onERC721Received(address(0), address(0), 0, ""), IERC721Receiver.onERC721Received.selector);
        vm.deal(other, 1 ether);
        vm.prank(other);
        (bool ok,) = address(account).call{value: 1 ether}("");
        assertTrue(ok);
    }

    // ------------------------------------------------------------ initialization

    function test_noInitializerToCall() public {
        (bool ok,) = address(account).call(abi.encodeWithSignature("initialize(bytes16,bytes32)", B_I, B_ROOT));
        assertFalse(ok);
        (ok,) = address(account).call(abi.encodeWithSignature("initialize(address,bytes16,bytes32,uint128)", address(ep), B_I, B_ROOT, 0));
        assertFalse(ok);
        assertEq(account.lmsRoot(), TEST_ROOT);
    }

    function test_constructorRejectsZeroKeyOrEntryPoint() public {
        vm.expectRevert(PQAccountV2.InvalidKey.selector);
        new PQAccountV2(IEntryPoint(address(ep)), bytes16(0), TEST_ROOT, 1);
        vm.expectRevert(PQAccountV2.InvalidKey.selector);
        new PQAccountV2(IEntryPoint(address(ep)), TEST_I, bytes32(0), 1);
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.ForbiddenTarget.selector, address(0)));
        new PQAccountV2(IEntryPoint(address(0)), TEST_I, TEST_ROOT, 1);
    }

    function test_factoryIsDeterministicAndIdempotent() public {
        PQAccountV2Factory f = new PQAccountV2Factory(IEntryPoint(address(ep)));
        address predicted = f.getAddress(TEST_I, TEST_ROOT, LIMIT, 7);
        PQAccountV2 a = f.createAccount(TEST_I, TEST_ROOT, LIMIT, 7);
        assertEq(address(a), predicted);
        assertEq(address(a.entryPoint()), address(ep));
        assertEq(a.dailyLimit(), LIMIT);
        assertEq(a.securityDelay(), 48 hours);
        assertEq(a.gasCostCapGwei(), 10_000_000);
        // second call returns the same account and does not touch it
        assertEq(address(f.createAccount(TEST_I, TEST_ROOT, LIMIT, 7)), predicted);
        assertEq(a.lmsRoot(), TEST_ROOT);
        // the address commits to key and limit
        assertTrue(f.getAddress(B_I, B_ROOT, LIMIT, 7) != predicted);
        assertTrue(f.getAddress(TEST_I, TEST_ROOT, LIMIT + 1, 7) != predicted);
    }

    function test_deployViaInitCode() public {
        PQAccountV2Factory f = new PQAccountV2Factory(IEntryPoint(address(ep)));
        address predicted = f.getAddress(TEST_I, TEST_ROOT, LIMIT, 1);
        vm.deal(predicted, 1 ether);
        PackedUserOperation memory op = buildOpFor(predicted, account.nonceFor(0, 0), transferCall(recipient, 0.01 ether));
        op.initCode = abi.encodePacked(address(f), abi.encodeCall(PQAccountV2Factory.createAccount, (TEST_I, TEST_ROOT, LIMIT, 1)));
        op.accountGasLimits = bytes32((uint256(5_000_000) << 128) | uint256(300_000));
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(1 gwei));
        op.signature = lmsSign(0, ep.getUserOpHash(op));
        submit(op);
        assertGt(predicted.code.length, 0);
        assertEq(recipient.balance, 0.01 ether);
    }

    // ------------------------------------------------------------ nonce, replay, malleability

    function test_replayFails() public {
        PackedUserOperation memory op = signedOp(5, transferCall(recipient, 1));
        submit(op);
        vm.expectRevert(failedOp("AA25 invalid account nonce"));
        submit(op);
    }

    function test_reusedLeafFails() public {
        submit(signedOp(5, transferCall(recipient, 1)));
        PackedUserOperation memory b = signedOp(5, transferCall(recipient, 2));
        vm.expectRevert(failedOp("AA25 invalid account nonce"));
        submit(b);
    }

    function test_bumpedSequenceFails() public {
        // after leaf 5 is used, sequence 1 is the EntryPoint's next valid nonce for that key; the account refuses it
        submit(signedOp(5, transferCall(recipient, 1)));
        PackedUserOperation memory op = buildOp(account.nonceFor(0, 5) | 1, transferCall(recipient, 1));
        op.signature = lmsSign(5, ep.getUserOpHash(op));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
    }

    function test_leafNonceMismatchFails() public {
        PackedUserOperation memory op = buildOp(account.nonceFor(0, 4), transferCall(recipient, 1));
        op.signature = lmsSign(3, ep.getUserOpHash(op));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
    }

    function test_wrongEpochFails() public {
        PackedUserOperation memory op = signedOpDir(KEY_DIR, 2, 3, transferCall(recipient, 1));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
        // epoch + 1 without a pending rotation
        op = signedOpDir(KEY_DIR, 1, 3, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (TEST_ROOT)));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
    }

    function test_crossChainReplayFails() public {
        PackedUserOperation memory op = signedOp(3, transferCall(recipient, 1));
        uint256 chainId = block.chainid;
        vm.chainId(chainId + 1);
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
        vm.chainId(chainId);
        submit(op);
        assertEq(recipient.balance, 1);
    }

    function test_otherEntryPointReplayFails() public {
        EntryPoint ep2 = new EntryPoint();
        PQAccountV2 twin = new PQAccountV2(IEntryPoint(address(ep2)), TEST_I, TEST_ROOT, LIMIT);
        vm.deal(address(twin), 1 ether);
        PackedUserOperation memory op = buildOpFor(address(twin), twin.nonceFor(0, 3), transferCall(recipient, 1));
        op.signature = lmsSign(3, ep.getUserOpHash(op)); // signed for the other EntryPoint
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(beneficiary, beneficiary);
        vm.expectRevert(failedOp("AA24 signature error"));
        ep2.handleOps(ops, beneficiary);
        // and the account refuses validation from any EntryPoint but its own
        vm.prank(address(ep));
        vm.expectRevert(PQAccountV2.NotEntryPoint.selector);
        twin.validateUserOp(op, bytes32(0), 0);
    }

    function test_signatureMalleabilityRejected() public {
        PackedUserOperation memory op = buildOp(account.nonceFor(0, 4), transferCall(recipient, 1));
        bytes32 h = ep.getUserOpHash(op);
        bytes memory good = lmsSign(4, h);
        uint256[9] memory offsets = [uint256(3), 7, 8, 39, 40, 2183, 2187, 2188, 2507];
        for (uint256 i = 0; i < offsets.length; i++) {
            bytes memory bad = bytes.concat(good);
            bad[offsets[i]] ^= 0x01;
            op.signature = bad;
            assertEq(validate(op, h), 1, "tampered byte accepted");
        }
        op.signature = bytes.concat(good, hex"00");
        assertEq(validate(op, h), 1, "extended signature accepted");
        bytes memory short = new bytes(2507);
        for (uint256 i = 0; i < 2507; i++) short[i] = good[i];
        op.signature = short;
        assertEq(validate(op, h), 1, "truncated signature accepted");
        op.signature = good;
        assertEq(validate(op, h ^ bytes32(uint256(1))), 1, "other hash accepted");
        assertEq(account.leavesUsed(), 0);
        assertEq(validate(op, h), 0);
        assertEq(account.leavesUsed(), 1);
    }

    // ------------------------------------------------------------ reserved leaves and gas cap

    function expectAA24(PackedUserOperation memory op) internal {
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
    }

    function test_reservedLeavesOnlyManageKeys() public {
        bytes memory proposeB = abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT));
        bytes memory cancel = abi.encodeCall(PQAccountV2.cancelKeyRotation, ());
        expectAA24(signedOp(1010, transferCall(recipient, 1)));
        expectAA24(signedOp(1020, transferCall(recipient, 1)));
        // proposals only on 1008..1015
        expectAA24(signedOp(1007, proposeB));
        expectAA24(signedOp(1016, proposeB));
        expectAA24(signedOp(1023, proposeB));
        // cancel only while something is pending
        expectAA24(signedOp(1016, cancel));
        expectAA24(signedOp(3, cancel));
        assertEq(account.leavesUsed(), 0, "failed key management spends no leaf");

        vm.expectEmit(address(account));
        emit PQAccountV2.KeyRotationRecorded(1, B_I, B_ROOT);
        vm.expectEmit(address(account));
        emit PQAccountV2.KeyRotationProposed(1, B_I, B_ROOT, uint48(block.timestamp + 48 hours));
        submit(signedOp(1015, proposeB));
        (,, uint48 executeAfter) = account.pendingKeyRotation();
        assertEq(executeAfter, block.timestamp + 48 hours);
        // a second proposal while one is pending does not validate, so it cannot burn a propose leaf
        expectAA24(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (C_I, C_ROOT))));
        submit(signedOp(1023, cancel));
        (,, executeAfter) = account.pendingKeyRotation();
        assertEq(executeAfter, 0);
        expectAA24(signedOp(1011, ""));
        expectAA24(signedOp(1017, abi.encodePacked(cancel, uint8(0))));
        assertEq(account.leavesUsed(), 2);
    }

    function test_proposeRejectsUnusableKeysInValidation() public {
        bytes memory dirty = abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT));
        dirty[35] = 0x01; // low byte of the bytes16 word
        expectAA24(signedOp(1008, dirty));
        expectAA24(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (TEST_I, TEST_ROOT))));
        expectAA24(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (bytes16(0), B_ROOT))));
        expectAA24(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, bytes32(0)))));
        expectAA24(signedOp(1008, abi.encodePacked(abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT)), uint8(0))));
        assertEq(account.leavesUsed(), 0);
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
    }

    function test_proposalWhoseExecutionFailedIsCancellableNotFinalizable() public {
        PackedUserOperation memory op = signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT)));
        // validation records the proposal; the execution call never runs (as when it runs out of gas)
        assertEq(validate(op, ep.getUserOpHash(op)), 0);
        (bytes16 pI, bytes32 pRoot, uint48 executeAfter) = account.pendingKeyRotation();
        assertEq(pI, B_I);
        assertEq(pRoot, B_ROOT);
        assertEq(executeAfter, 0);
        // the EntryPoint cannot start a delay for anything validation did not record
        asEP();
        vm.expectRevert(PQAccountV2.RotationNotRecorded.selector);
        account.proposeKeyRotation(C_I, C_ROOT);
        vm.warp(block.timestamp + 30 days);
        expectAA24(signedOpDir(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT))));
        expectAA24(signedOp(1009, abi.encodeCall(PQAccountV2.proposeKeyRotation, (C_I, C_ROOT))));
        submit(signedOp(1016, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())));
        (, pRoot,) = account.pendingKeyRotation();
        assertEq(pRoot, bytes32(0));
    }

    function test_proposeValidationGas() public {
        PackedUserOperation memory op = signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT)));
        bytes32 h = ep.getUserOpHash(op);
        vm.prank(address(ep));
        uint256 g = gasleft();
        account.validateUserOp(op, h, 0);
        g -= gasleft();
        emit log_named_uint("validateUserOp gas, proposeKeyRotation", g);
        assertLt(g, 400_000);
    }

    function test_currentKeyCannotFinalize() public {
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        vm.warp(block.timestamp + 3 days);
        PackedUserOperation memory op = signedOp(6, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
    }

    function test_gasCostCap() public {
        PackedUserOperation memory op = buildOp(account.nonceFor(0, 7), transferCall(recipient, 1));
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(100 gwei)); // 850k gas * 100 gwei = 0.085 QMS
        op.signature = lmsSign(7, ep.getUserOpHash(op));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);

        asEP();
        vm.expectEmit(address(account));
        emit PQAccountV2.GasCostCapIncreaseProposed(100_000_000, uint48(block.timestamp + 48 hours));
        account.setGasCostCap(100_000_000);
        assertEq(account.gasCostCapGwei(), 10_000_000);
        vm.expectRevert(failedOp("AA22 expired or not due"));
        submit(op);
        vm.warp(block.timestamp + 48 hours);
        assertEq(account.gasCostCapGwei(), 100_000_000);
        submit(op);
        assertEq(recipient.balance, 1);

        asEP();
        account.setGasCostCap(1_000_000); // settles the raise, then lowers at once
        assertEq(account.gasCostCapGwei(), 1_000_000);
        PackedUserOperation memory normal = signedOp(8, transferCall(recipient, 1)); // 0.0017 QMS > 0.001 cap
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(normal);

        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.InvalidGasCostCap.selector, uint48(999_999)));
        account.setGasCostCap(999_999);
    }

    function test_gasCapIgnoredWithPaymaster() public {
        PackedUserOperation memory op = buildOp(account.nonceFor(0, 9), transferCall(recipient, 1));
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(1000 gwei));
        bytes32 h = keccak256("paymaster op");
        op.signature = lmsSign(9, h);
        assertEq(validate(op, h), 1);
        op.paymasterAndData = abi.encodePacked(address(0xbeef), uint128(100_000), uint128(100_000));
        assertEq(validate(op, h), 0);
    }

    function test_cancelGasCostCapIncrease() public {
        asEP();
        account.setGasCostCap(20_000_000);
        asEP();
        account.cancelGasCostCapIncrease();
        vm.warp(block.timestamp + 3 days);
        assertEq(account.gasCostCapGwei(), 10_000_000);
        asEP();
        vm.expectRevert(PQAccountV2.NothingPending.selector);
        account.cancelGasCostCapIncrease();
    }

    // ------------------------------------------------------------ key rotation

    function test_delayedRotationFullFlow() public {
        vm.expectEmit(address(account));
        emit PQAccountV2.KeyRotationProposed(1, B_I, B_ROOT, uint48(block.timestamp + 48 hours));
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        (bytes16 pI, bytes32 pRoot, uint48 executeAfter) = account.pendingKeyRotation();
        assertEq(pI, B_I);
        assertEq(pRoot, B_ROOT);

        PackedUserOperation memory fin = signedOpDir(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)));
        bytes32 finHash = ep.getUserOpHash(fin);
        // the pending key's op carries validAfter = executeAfter
        // direct validateUserOp is not an eth_call here, so undo its state writes: on chain a simulation is an
        // eth_call and a not-yet-due finalize reverts the bundle (AA22), so neither marks the finalize as tried
        uint256 snap = vm.snapshotState();
        uint256 vd = validate(fin, finHash);
        vm.revertToState(snap);
        assertEq(uint160(vd), 0);
        assertEq(uint48(vd >> 208), executeAfter);

        vm.warp(executeAfter - 1);
        vm.expectRevert(failedOp("AA22 expired or not due"));
        submit(fin);
        // the current key keeps working until the new key activates itself
        submit(signedOp(1, transferCall(recipient, 1)));
        assertEq(account.keyEpoch(), 0);

        vm.warp(executeAfter);
        vm.expectEmit(address(account));
        emit PQAccountV2.KeyRotated(1, B_I, B_ROOT);
        submit(fin);
        assertEq(account.keyEpoch(), 1);
        assertEq(account.lmsRoot(), B_ROOT);
        assertEq(account.lmsI(), B_I);
        assertTrue(account.retiredRoot(TEST_ROOT));
        assertEq(account.leavesUsed(), 1);
        (,, executeAfter) = account.pendingKeyRotation();
        assertEq(executeAfter, 0);

        // old key is dead in both epochs
        PackedUserOperation memory old = signedOpDir(KEY_DIR, 0, 2, transferCall(recipient, 1));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(old);
        old = signedOpDir(KEY_DIR, 1, 2, transferCall(recipient, 1));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(old);

        submit(signedOpDir(KEY_B, 1, 1, transferCall(recipient, 1)));
        assertEq(recipient.balance, 2);
        assertEq(account.leavesUsed(), 2);
    }

    function test_cancelledRotationCannotFinalize() public {
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        PackedUserOperation memory fin = signedOpDir(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)));
        vm.expectEmit(address(account));
        emit PQAccountV2.KeyRotationCancelled(1, B_I, B_ROOT);
        submit(signedOp(1, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())));
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(fin);
        // a different key proposed later cannot be activated by the old finalize op either
        submit(signedOp(1009, abi.encodeCall(PQAccountV2.proposeKeyRotation, (C_I, C_ROOT))));
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(fin);
    }

    function test_pendingKeyCanOnlySignItsActivation() public {
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        vm.warp(block.timestamp + 3 days);
        PackedUserOperation memory op = signedOpDir(KEY_B, 1, 0, transferCall(recipient, 1));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
        op = signedOpDir(KEY_B, 1, 1, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (C_ROOT)));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
        op = signedOpDir(KEY_B, 1, 2, abi.encodePacked(abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)), uint8(0)));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
        // a key that is not the pending one cannot finalize it
        op = signedOpDir(KEY_C, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
    }

    function test_finalizeRechecksState() public {
        asEP();
        vm.expectRevert(PQAccountV2.NoPendingRotation.selector);
        account.finalizeKeyRotation(B_ROOT);
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        (,, uint48 executeAfter) = account.pendingKeyRotation();
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.RotationNotReady.selector, executeAfter));
        account.finalizeKeyRotation(B_ROOT);
        vm.warp(executeAfter);
        asEP();
        vm.expectRevert(PQAccountV2.RootMismatch.selector);
        account.finalizeKeyRotation(C_ROOT);
        asEP();
        account.finalizeKeyRotation(B_ROOT);
        assertEq(account.lmsRoot(), B_ROOT);
    }

    function test_rotationGuards() public {
        // the execution calls alone change nothing
        asEP();
        vm.expectRevert(PQAccountV2.RotationNotRecorded.selector);
        account.proposeKeyRotation(B_I, B_ROOT);
        asEP();
        account.cancelKeyRotation();
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        (,, uint48 executeAfter) = account.pendingKeyRotation();
        // replaying the execution call cannot restart the delay
        vm.warp(block.timestamp + 1 days);
        asEP();
        vm.expectRevert(PQAccountV2.RotationNotRecorded.selector);
        account.proposeKeyRotation(B_I, B_ROOT);
        asEP();
        account.cancelKeyRotation();
        (, bytes32 pRoot, uint48 after2) = account.pendingKeyRotation();
        assertEq(pRoot, B_ROOT);
        assertEq(after2, executeAfter);
    }

    function test_retiredKeyCannotReturn() public {
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        vm.warp(block.timestamp + 48 hours);
        asEP();
        account.finalizeKeyRotation(B_ROOT);
        expectAA24(signedOpDir(KEY_B, 1, 1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (TEST_I, TEST_ROOT))));
        expectAA24(signedOpDir(KEY_B, 1, 1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        submit(signedOpDir(KEY_B, 1, 1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (C_I, C_ROOT))));
    }

    function test_noImmediateRotationEvenWhenExhausted() public {
        setLeavesUsed(account, 1023);
        vm.prank(address(ep));
        (bool ok,) = address(account).call(abi.encodeWithSignature("rotateKeyEmergency(bytes16,bytes32)", B_I, B_ROOT));
        assertFalse(ok);
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        vm.warp(block.timestamp + 48 hours - 1);
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.RotationNotReady.selector, uint48(T0 + 48 hours)));
        account.finalizeKeyRotation(B_ROOT);
        assertEq(account.lmsRoot(), TEST_ROOT);
    }

    function test_nearlyExhaustedKeyRotatesViaReservedLeaves() public {
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (C_I, C_ROOT))));
        setLeavesUsed(account, 1007);
        vm.expectEmit(address(account));
        emit PQAccountV2.KeyRotationCancelled(1, C_I, C_ROOT);
        submit(signedOp(1020, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())));
        submit(signedOp(1009, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        vm.warp(block.timestamp + 48 hours);
        vm.expectEmit(address(account));
        emit PQAccountV2.KeyRotated(1, B_I, B_ROOT);
        submit(signedOpDir(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT))));
        assertEq(account.keyEpoch(), 1);
        assertEq(account.lmsRoot(), B_ROOT);
        assertEq(account.leavesUsed(), 1);
        submit(signedOpDir(KEY_B, 1, 1, transferCall(recipient, 1)));
        assertEq(recipient.balance, 1);
    }

    function test_rotationInProgressCannotStrand() public {
        // propose a key nobody holds
        bytes16 lostI = bytes16(keccak256("lost I"));
        bytes32 lostRoot = keccak256("lost root");
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (lostI, lostRoot))));
        vm.warp(block.timestamp + 30 days);
        // long after the delay the current key still has full control
        submit(signedOp(1, transferCall(recipient, 1)));
        assertEq(account.keyEpoch(), 0);
        // even with every normal leaf spent, the reserved leaves cancel and re-propose
        submit(signedOp(1016, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())));
        submit(signedOp(1009, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        vm.warp(block.timestamp + 48 hours);
        submit(signedOpDir(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT))));
        assertEq(account.lmsRoot(), B_ROOT);
    }

    // ------------------------------------------------------------ spending policy

    function test_dailyLimit() public {
        asEP();
        account.execute(recipient, 0.6 ether, "");
        asEP();
        account.execute(other, 0.4 ether, "");
        assertEq(account.remainingToday(), 0);
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.DailyLimitExceeded.selector, 1 ether, 1 ether + 1));
        account.execute(recipient, 1, "");
        // zero-value calls and calls to self are not spending
        asEP();
        account.execute(recipient, 0, "");
        asEP();
        account.execute(address(account), 5 ether, "");
        vm.warp((block.timestamp / 1 days + 1) * 1 days);
        assertEq(account.spentToday(), 0);
        asEP();
        account.execute(recipient, 1 ether, "");
        assertEq(recipient.balance, 1.6 ether);
    }

    function test_lowerLimitImmediateRaiseDelayed() public {
        asEP();
        vm.expectEmit(address(account));
        emit PQAccountV2.DailyLimitChanged(1 ether, 0.5 ether);
        account.setDailyLimit(0.5 ether);
        assertEq(account.dailyLimit(), 0.5 ether);

        asEP();
        vm.expectEmit(address(account));
        emit PQAccountV2.DailyLimitIncreaseProposed(2 ether, uint48(block.timestamp + 48 hours));
        account.setDailyLimit(2 ether);
        assertEq(account.dailyLimit(), 0.5 ether);
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.DailyLimitExceeded.selector, 0.5 ether, 0.6 ether));
        account.execute(recipient, 0.6 ether, "");
        vm.warp(block.timestamp + 48 hours - 1);
        assertEq(account.dailyLimit(), 0.5 ether);
        vm.warp(block.timestamp + 1);
        assertEq(account.dailyLimit(), 2 ether);
        asEP();
        account.execute(recipient, 1.5 ether, "");

        // a matured raise is settled before a later change; lowering drops a pending raise
        asEP();
        account.setDailyLimit(5 ether);
        asEP();
        vm.expectEmit(address(account));
        emit PQAccountV2.DailyLimitIncreaseCancelled(5 ether);
        account.setDailyLimit(0.1 ether);
        vm.warp(block.timestamp + 10 days);
        assertEq(account.dailyLimit(), 0.1 ether);
        (uint128 v, uint48 a) = account.pendingDailyLimit();
        assertEq(v, 0);
        assertEq(a, 0);
    }

    function test_cancelDailyLimitIncrease() public {
        asEP();
        account.setDailyLimit(3 ether);
        asEP();
        account.cancelDailyLimitIncrease();
        vm.warp(block.timestamp + 3 days);
        assertEq(account.dailyLimit(), 1 ether);
        asEP();
        vm.expectRevert(PQAccountV2.NothingPending.selector);
        account.cancelDailyLimitIncrease();
    }

    function test_allowlist() public {
        asEP();
        vm.expectEmit(address(account));
        emit PQAccountV2.AllowlistAddProposed(recipient, uint48(block.timestamp + 48 hours));
        account.setAllowlisted(recipient, true);
        assertFalse(account.isAllowlisted(recipient));
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.DailyLimitExceeded.selector, 1 ether, 2 ether));
        account.execute(recipient, 2 ether, "");
        vm.warp(block.timestamp + 48 hours);
        assertTrue(account.isAllowlisted(recipient));
        asEP();
        account.execute(recipient, 5 ether, "");
        assertEq(account.spentToday(), 0);
        // re-adding an allowlisted target does not restart its timer
        asEP();
        account.setAllowlisted(recipient, true);
        assertTrue(account.isAllowlisted(recipient));
        asEP();
        vm.expectEmit(address(account));
        emit PQAccountV2.AllowlistRemoved(recipient);
        account.setAllowlisted(recipient, false);
        assertFalse(account.isAllowlisted(recipient));
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.DailyLimitExceeded.selector, 1 ether, 2 ether));
        account.execute(recipient, 2 ether, "");
    }

    function test_allowlistForbiddenTargets() public {
        address[3] memory bad = [address(0), address(account), address(ep)];
        for (uint256 i = 0; i < 3; i++) {
            asEP();
            vm.expectRevert(abi.encodeWithSelector(PQAccountV2.ForbiddenTarget.selector, bad[i]));
            account.setAllowlisted(bad[i], true);
        }
    }

    function test_depositWithdrawCountsAgainstLimit() public {
        asEP();
        account.addDeposit(3 ether);
        assertEq(account.getDeposit(), 3 ether);
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.DailyLimitExceeded.selector, 1 ether, 1.5 ether));
        account.withdrawDepositTo(payable(recipient), 1.5 ether);
        asEP();
        account.withdrawDepositTo(payable(address(account)), 2 ether);
        asEP();
        vm.expectEmit(address(account));
        emit PQAccountV2.DepositWithdrawn(recipient, 0.5 ether);
        account.withdrawDepositTo(payable(recipient), 0.5 ether);
        assertEq(recipient.balance, 0.5 ether);
        assertEq(account.spentToday(), 0.5 ether);
    }

    function test_securityDelay() public {
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.InvalidDelay.selector, uint32(59 minutes)));
        account.setSecurityDelay(59 minutes);
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.InvalidDelay.selector, uint32(31 days)));
        account.setSecurityDelay(31 days);

        asEP();
        vm.expectEmit(address(account));
        emit PQAccountV2.SecurityDelayChanged(48 hours, 72 hours);
        account.setSecurityDelay(72 hours);
        assertEq(account.securityDelay(), 72 hours);

        asEP();
        vm.expectEmit(address(account));
        emit PQAccountV2.SecurityDelayDecreaseProposed(2 hours, uint48(block.timestamp + 72 hours));
        account.setSecurityDelay(2 hours);
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        (,, uint48 executeAfter) = account.pendingKeyRotation();
        assertEq(executeAfter, block.timestamp + 72 hours);
        submit(signedOp(1016, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())));

        vm.warp(block.timestamp + 72 hours);
        assertEq(account.securityDelay(), 2 hours);
        submit(signedOp(1009, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        (,, executeAfter) = account.pendingKeyRotation();
        assertEq(executeAfter, block.timestamp + 2 hours);

        // raising is immediate and drops a pending decrease
        asEP();
        account.setSecurityDelay(1 hours);
        asEP();
        account.setSecurityDelay(5 days);
        vm.warp(block.timestamp + 30 days);
        assertEq(account.securityDelay(), 5 days);
        asEP();
        vm.expectRevert(PQAccountV2.NothingPending.selector);
        account.cancelSecurityDelayDecrease();
    }
}
