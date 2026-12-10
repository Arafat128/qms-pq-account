// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {Test} from "forge-std/Test.sol";

/// @dev Signs through the real TypeScript signer via ffi, using the committed TEST-ONLY key
///      (seed = sha256("qms-pq-account TEST ONLY foundry"), public by design).
abstract contract LmsTestBase is Test {
    bytes16 internal constant TEST_I = 0x6030507feaa9e27c3c33c945c74adaa4;
    bytes32 internal constant TEST_ROOT = 0x9eb2bfc34a314797cb2ecd756601db44faaf53ee433ab1865da7ce1188ead1d9;
    string internal constant KEY_DIR = "test/fixtures/lms-testkey";

    function lmsSign(uint256 q, bytes32 message, uint256 grind) internal returns (bytes memory) {
        string[] memory cmd = new string[](11);
        cmd[0] = "node";
        cmd[1] = "signer/src/cli.ts";
        cmd[2] = "test-sign";
        cmd[3] = "--dir";
        cmd[4] = KEY_DIR;
        cmd[5] = "--q";
        cmd[6] = vm.toString(q);
        cmd[7] = "--msg";
        cmd[8] = vm.toString(message);
        cmd[9] = "--grind";
        cmd[10] = vm.toString(grind);
        bytes memory sig = vm.ffi(cmd);
        require(sig.length == 2508, "ffi signer returned an unexpected length");
        return sig;
    }

    function lmsSign(uint256 q, bytes32 message) internal returns (bytes memory) {
        return lmsSign(q, message, 1);
    }
}
