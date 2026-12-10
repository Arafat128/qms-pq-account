// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/// @title LMSVerifier
/// @notice RFC 8554 LMS verifier for LMS_SHA256_M32_H10 + LMOTS_SHA256_N32_W4 over a 32-byte message.
/// @dev Hashing goes through the SHA-256 precompile (0x02). Hash inputs are built in scratch memory
///      past the free memory pointer and the hash-chain value is updated in place, so each chain
///      step is one mstore8 plus one precompile call.
///      Signature layout (2508 bytes): u32 q | u32 lmotsType | C[32] | y[67][32] | u32 lmsType | path[10][32].
library LMSVerifier {
    uint256 internal constant SIG_LEN = 2508;
    uint256 internal constant H = 10;
    uint256 internal constant LEAVES = 1024;
    uint32 internal constant LMOTS_TYPE = 3;
    uint32 internal constant LMS_TYPE = 6;

    function verify(bytes16 I, bytes32 root, bytes32 message, bytes calldata sig) internal view returns (bool ok) {
        if (sig.length != SIG_LEN) return false;
        assembly ("memory-safe") {
            let s := sig.offset
            let q := shr(224, calldataload(s))
            ok := and(
                and(eq(and(shr(192, calldataload(s)), 0xffffffff), 3), eq(shr(224, calldataload(add(s, 2184))), 6)),
                lt(q, 1024)
            )
            if ok {
                let buf := mload(0x40)
                let zbuf := add(buf, 0x80)
                let pre := or(I, shl(96, q))

                // Q = H(I || u32(q) || u16(D_MESG) || C || message)
                mstore(buf, or(pre, shl(80, 0x8181)))
                calldatacopy(add(buf, 22), add(s, 8), 32)
                mstore(add(buf, 54), message)
                if iszero(staticcall(gas(), 0x02, buf, 86, 0x00, 0x20)) { revert(0, 0) }
                let Q := mload(0x00)

                // checksum = sum over 64 nibbles of (15 - nibble)
                let x := add(and(Q, 0x0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f), and(shr(4, Q), 0x0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f))
                x := add(and(x, 0x00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff), and(shr(8, x), 0x00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff))
                x := add(and(x, 0x0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff), and(shr(16, x), 0x0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff))
                x := add(and(x, 0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff), and(shr(32, x), 0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff))
                x := add(and(x, 0x0000000000000000ffffffffffffffff0000000000000000ffffffffffffffff), shr(64, x))
                x := add(and(x, 0xffffffffffffffffffffffffffffffff), shr(128, x))
                let cs := sub(960, and(x, 0xffff))

                // z[i] = chain(y[i], a[i] .. 14)
                mstore(zbuf, or(pre, shl(80, 0x8080)))
                let yOff := add(s, 40)
                let jPtr := add(buf, 22)
                let tPtr := add(buf, 23)
                for { let i := 0 } lt(i, 67) { i := add(i, 1) } {
                    let a
                    switch lt(i, 64)
                    case 1 { a := and(shr(sub(252, shl(2, i)), Q), 0xf) }
                    default { a := and(shr(shl(2, sub(66, i)), cs), 0xf) }
                    mstore(buf, or(pre, shl(80, i)))
                    calldatacopy(tPtr, add(yOff, shl(5, i)), 32)
                    for { let j := a } lt(j, 15) { j := add(j, 1) } {
                        mstore8(jPtr, j)
                        if iszero(staticcall(gas(), 0x02, buf, 55, tPtr, 0x20)) { revert(0, 0) }
                    }
                    mstore(add(zbuf, add(22, shl(5, i))), mload(tPtr))
                }

                // Kc = H(I || u32(q) || u16(D_PBLC) || z[0..66])
                if iszero(staticcall(gas(), 0x02, zbuf, 2166, 0x00, 0x20)) { revert(0, 0) }

                // leaf and root
                let node := add(1024, q)
                mstore(buf, or(I, or(shl(96, node), shl(80, 0x8282))))
                mstore(add(buf, 22), mload(0x00))
                if iszero(staticcall(gas(), 0x02, buf, 54, 0x00, 0x20)) { revert(0, 0) }
                let pOff := add(s, 2188)
                for { let i := 0 } lt(i, 10) { i := add(i, 1) } {
                    let tmp := mload(0x00)
                    mstore(buf, or(I, or(shl(96, shr(1, node)), shl(80, 0x8383))))
                    switch and(node, 1)
                    case 1 {
                        calldatacopy(add(buf, 22), add(pOff, shl(5, i)), 32)
                        mstore(add(buf, 54), tmp)
                    }
                    default {
                        mstore(add(buf, 22), tmp)
                        calldatacopy(add(buf, 54), add(pOff, shl(5, i)), 32)
                    }
                    if iszero(staticcall(gas(), 0x02, buf, 86, 0x00, 0x20)) { revert(0, 0) }
                    node := shr(1, node)
                }
                ok := eq(mload(0x00), root)
            }
        }
    }
}
