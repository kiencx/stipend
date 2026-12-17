// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Result-handle derivation of the FHEVM host executor for binary operations, as reproduced during the internal security review
///         against a live chain-97 `pay` and matched by the in-memory stack:
///         keccak256("FHE_comp" | op | lhs | rhs | scalarByte | ACL | chainid | blockhash(n-1) | block.timestamp),
///         first 21 bytes, then 0xff | chainid (8 bytes) | FHE type | version 0.
///         Everything in it is public, so anyone can compute the handle an operation WILL produce in a given block;
///         computing it does not grant ACL access to it.
library HandleFormula {
    uint8 internal constant OP_ADD = 0;
    uint8 internal constant OP_SUB = 1;
    uint8 internal constant OP_BIT_AND = 5;
    uint8 internal constant OP_LE = 16;
    uint8 internal constant OP_MIN = 18;
    uint8 internal constant TYPE_BOOL = 0;
    uint8 internal constant TYPE_UINT64 = 5;

    function binary(uint8 op, bytes32 lhs, bytes32 rhs, uint8 fheType, address acl) internal view returns (bytes32) {
        bytes32 pre = keccak256(
            abi.encodePacked(
                bytes8("FHE_comp"),
                op,
                lhs,
                rhs,
                bytes1(0),
                acl,
                block.chainid,
                blockhash(block.number - 1),
                block.timestamp
            )
        );
        return (pre & 0xffffffffffffffffffffffffffffffffffffffffff0000000000000000000000) | bytes32(uint256(0xff) << 80)
            | bytes32(uint256(uint64(block.chainid)) << 16) | bytes32(uint256(fheType) << 8);
    }
}
