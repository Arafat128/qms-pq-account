// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {LmsTestBase} from "./utils/LmsTestBase.sol";
import {LMSVerifierHarness} from "../src/LMSVerifierHarness.sol";

contract LMSVerifierTest is LmsTestBase {
    LMSVerifierHarness internal v;
    bytes32 internal constant MSG = keccak256("qms-pq-account");

    function setUp() public {
        v = new LMSVerifierHarness();
    }

    function both(bytes32 m, bytes memory sig) internal view returns (bool a, bool r) {
        a = v.verify(TEST_I, TEST_ROOT, m, sig);
        r = v.verifyRef(TEST_I, TEST_ROOT, m, sig);
    }

    function assertRejected(bytes32 m, bytes memory sig) internal view {
        (bool a, bool r) = both(m, sig);
        assertFalse(a, "optimized verifier accepted");
        assertFalse(r, "reference verifier accepted");
    }

    function test_validSignaturePasses() public {
        uint256[4] memory qs = [uint256(0), 1, 513, 1023];
        for (uint256 k = 0; k < qs.length; k++) {
            bytes memory sig = lmsSign(qs[k], MSG);
            (bool a, bool r) = both(MSG, sig);
            assertTrue(a && r, "valid signature rejected");
        }
    }

    function test_groundSignaturePasses() public {
        bytes memory sig = lmsSign(42, MSG, 4096);
        (bool a, bool r) = both(MSG, sig);
        assertTrue(a && r);
    }

    function test_tamperedHashFails() public {
        bytes memory sig = lmsSign(9, MSG);
        assertRejected(MSG ^ bytes32(uint256(1)), sig);
        assertRejected(bytes32(0), sig);
    }

    function test_tamperedSignatureFails() public {
        bytes memory sig = lmsSign(9, MSG);
        uint256[7] memory offsets = [uint256(3), 8, 39, 40, 1200, 2183, 2507];
        for (uint256 k = 0; k < offsets.length; k++) {
            bytes memory t = bytes.concat(sig);
            t[offsets[k]] ^= 0x01;
            assertRejected(MSG, t);
        }
    }

    function test_wrongTypeCodesFail() public {
        bytes memory sig = lmsSign(9, MSG);
        bytes memory t = bytes.concat(sig);
        t[7] = 0x04;
        assertRejected(MSG, t);
        t = bytes.concat(sig);
        t[2187] = 0x05;
        assertRejected(MSG, t);
    }

    function test_outOfRangeLeafFails() public {
        bytes memory sig = lmsSign(9, MSG);
        sig[2] = 0x04;
        sig[3] = 0x00;
        assertRejected(MSG, sig);
    }

    function test_wrongLengthFails() public {
        bytes memory sig = lmsSign(9, MSG);
        assertRejected(MSG, bytes.concat(sig, hex"00"));
        bytes memory short = new bytes(2507);
        for (uint256 i = 0; i < 2507; i++) short[i] = sig[i];
        assertRejected(MSG, short);
        assertRejected(MSG, "");
    }

    function test_signatureForOtherKeyFails() public {
        bytes memory sig = lmsSign(9, MSG);
        assertFalse(v.verify(bytes16(uint128(1)), TEST_ROOT, MSG, sig));
        assertFalse(v.verify(TEST_I, bytes32(uint256(1)), MSG, sig));
    }

    function testFuzz_garbageNeverVerifies(bytes32 m, bytes32 seed, uint16 q) public view {
        bytes memory sig = new bytes(2508);
        for (uint256 i = 0; i < 2508; i += 32) {
            bytes32 w = keccak256(abi.encode(seed, i));
            for (uint256 j = 0; j < 32 && i + j < 2508; j++) sig[i + j] = w[j];
        }
        sig[0] = 0; sig[1] = 0; sig[2] = bytes1(uint8((q % 1024) >> 8)); sig[3] = bytes1(uint8(q % 1024));
        sig[4] = 0; sig[5] = 0; sig[6] = 0; sig[7] = 0x03;
        sig[2184] = 0; sig[2185] = 0; sig[2186] = 0; sig[2187] = 0x06;
        assertRejected(m, sig);
    }
}
