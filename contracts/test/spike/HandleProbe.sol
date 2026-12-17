// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title HandleProbe (feasibility spike only, not deployed with Stipend)
/// @notice Shows how the host executor derives result handles, to explain the handle collision between SpikePay's
///         `spent` and the merchant's cUSDCMock balance, and to test the operand-order mitigation.
///         Call `probe` with eth_call: it returns handles and needs no proof.
contract HandleProbe is ZamaBscConfig {
    function probe(uint64 x)
        external
        returns (bytes32 zeroPlusX, bytes32 zeroPlusXAgain, bytes32 xPlusZero, bytes32 trivialZeroA, bytes32 trivialZeroB)
    {
        euint64 zero = FHE.asEuint64(0);
        euint64 v = FHE.asEuint64(x);
        zeroPlusX = euint64.unwrap(FHE.add(zero, v));
        zeroPlusXAgain = euint64.unwrap(FHE.add(FHE.asEuint64(0), FHE.asEuint64(x)));
        xPlusZero = euint64.unwrap(FHE.add(v, zero));
        trivialZeroA = euint64.unwrap(zero);
        trivialZeroB = euint64.unwrap(FHE.asEuint64(0));
    }
}
