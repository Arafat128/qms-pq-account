// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {EntryPoint} from "account-abstraction/core/EntryPoint.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {LmsTestBase} from "./LmsTestBase.sol";
import {PQAccountV2} from "../../src/PQAccountV2.sol";

abstract contract V2TestBase is LmsTestBase {
    // Second and third TEST-ONLY keys (public seeds, see signer/src/cli.ts keygen --test).
    bytes16 internal constant B_I = 0xe58e9d21a8fd5adce39ec2a0037a6a07;
    bytes32 internal constant B_ROOT = 0xf1ab8759b8b234ac81e33a9a1092a0eec2a5a071c9d328b3fdd35bb4fe0e5ae1;
    string internal constant KEY_B = "test/fixtures/lms-testkey-b";
    bytes16 internal constant C_I = 0x8ad9c0711b1f486c643b752658a2ffad;
    bytes32 internal constant C_ROOT = 0xd74b7d7412b366d1c248f1d03baef127b4ebe7f23d092126634e0b08964307d2;
    string internal constant KEY_C = "test/fixtures/lms-testkey-c";

    uint128 internal constant LIMIT = 1 ether;
    uint256 internal constant T0 = 1_800_000_000;

    EntryPoint internal ep;
    PQAccountV2 internal account;
    address payable internal beneficiary = payable(makeAddr("beneficiary"));
    address internal recipient = makeAddr("recipient");

    function setUpV2() internal {
        vm.warp(T0);
        ep = new EntryPoint();
        account = new PQAccountV2(IEntryPoint(address(ep)), TEST_I, TEST_ROOT, LIMIT);
        vm.deal(address(account), 100 ether);
    }

    function lmsSignDir(string memory dir, uint256 q, bytes32 message) internal returns (bytes memory) {
        string[] memory cmd = new string[](11);
        cmd[0] = "node";
        cmd[1] = "signer/src/cli.ts";
        cmd[2] = "test-sign";
        cmd[3] = "--dir";
        cmd[4] = dir;
        cmd[5] = "--q";
        cmd[6] = vm.toString(q);
        cmd[7] = "--msg";
        cmd[8] = vm.toString(message);
        cmd[9] = "--grind";
        cmd[10] = "1";
        bytes memory sig = vm.ffi(cmd);
        require(sig.length == 2508, "ffi signer returned an unexpected length");
        return sig;
    }

    function buildOpFor(address sender, uint256 nonce, bytes memory callData)
        internal
        pure
        returns (PackedUserOperation memory op)
    {
        op.sender = sender;
        op.nonce = nonce;
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(450_000) << 128) | uint256(300_000));
        op.preVerificationGas = 100_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(2 gwei));
    }

    function buildOp(uint256 nonce, bytes memory callData) internal view returns (PackedUserOperation memory) {
        return buildOpFor(address(account), nonce, callData);
    }

    function signedOpDir(string memory dir, uint64 epoch, uint256 q, bytes memory callData)
        internal
        returns (PackedUserOperation memory op)
    {
        op = buildOp(account.nonceFor(epoch, q), callData);
        op.signature = lmsSignDir(dir, q, ep.getUserOpHash(op));
    }

    function signedOp(uint256 q, bytes memory callData) internal returns (PackedUserOperation memory) {
        return signedOpDir(KEY_DIR, account.keyEpoch(), q, callData);
    }

    function submit(PackedUserOperation memory op) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(beneficiary, beneficiary);
        ep.handleOps(ops, beneficiary);
    }

    function failedOp(string memory reason) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, reason);
    }

    function transferCall(address to, uint256 amount) internal pure returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.execute, (to, amount, ""));
    }

    function validate(PackedUserOperation memory op, bytes32 h) internal returns (uint256) {
        vm.prank(address(ep));
        return account.validateUserOp(op, h, 0);
    }

    /// @dev Simulates leaves consumed on chain (slot 0 bits 192..207 hold leavesUsed).
    function setLeavesUsed(PQAccountV2 acct, uint16 used) internal {
        uint256 v = uint256(vm.load(address(acct), bytes32(0)));
        v = (v & ~(uint256(0xffff) << 192)) | (uint256(used) << 192);
        vm.store(address(acct), bytes32(0), bytes32(v));
        require(acct.leavesUsed() == used, "leavesUsed slot layout changed");
    }
}
