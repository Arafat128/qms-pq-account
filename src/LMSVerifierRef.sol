// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/// @title LMSVerifierRef
/// @notice Straightforward RFC 8554 LMS-H10/W4 verifier (abi.encodePacked + sha256). Kept as the readable
///         reference and the "before" baseline for LMSVerifier; both must agree on every input.
library LMSVerifierRef {
    uint256 internal constant SIG_LEN = 2508;

    function verify(bytes16 I, bytes32 root, bytes32 message, bytes calldata sig) internal pure returns (bool) {
        if (sig.length != SIG_LEN) return false;
        uint32 q = uint32(bytes4(sig[0:4]));
        if (uint32(bytes4(sig[4:8])) != 3 || uint32(bytes4(sig[2184:2188])) != 6 || q >= 1024) return false;

        bytes32 Q = sha256(abi.encodePacked(I, q, uint16(0x8181), bytes32(sig[8:40]), message));
        uint256 sum;
        for (uint256 i = 0; i < 64; i++) sum += 15 - nibble(Q, i);

        bytes32[67] memory z;
        for (uint256 i = 0; i < 67; i++) {
            uint256 a = i < 64 ? nibble(Q, i) : (sum >> (4 * (66 - i))) & 0xf;
            bytes32 tmp = bytes32(sig[40 + 32 * i:72 + 32 * i]);
            for (uint256 j = a; j < 15; j++) tmp = sha256(abi.encodePacked(I, q, uint16(i), uint8(j), tmp));
            z[i] = tmp;
        }
        bytes32 Kc = sha256(abi.encodePacked(I, q, uint16(0x8080), z));

        uint32 node = 1024 + q;
        bytes32 h = sha256(abi.encodePacked(I, node, uint16(0x8282), Kc));
        for (uint256 i = 0; i < 10; i++) {
            bytes32 p = bytes32(sig[2188 + 32 * i:2220 + 32 * i]);
            h = node & 1 == 1
                ? sha256(abi.encodePacked(I, node / 2, uint16(0x8383), p, h))
                : sha256(abi.encodePacked(I, node / 2, uint16(0x8383), h, p));
            node /= 2;
        }
        return h == root;
    }

    function nibble(bytes32 b, uint256 i) private pure returns (uint256) {
        return (uint256(b) >> (252 - 4 * i)) & 0xf;
    }
}
