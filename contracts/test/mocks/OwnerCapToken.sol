// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {Stipend} from "../../src/Stipend.sol";

/// @notice TEST ONLY. Hostile token that OWNS an allowance on the Stipend it serves, created with an empty proof from a
///         handle it holds persistently. Afterwards both the token and Stipend hold that cap handle persistently, so
///         the token-persistence and "Stipend can use it" clauses of `_checkTransferred` both pass. When someone else
///         pays, it returns its own cap as `transferred`. Only the clause "Stipend already holds it persistently"
///         (`Impl.persistAllowed(h, address(this))`) stops it. Finding R1c of the internal security review.
contract OwnerCapToken is ZamaBscConfig {
    bytes32 public myCap;

    function setup(Stipend s, address someAgent) external {
        euint64 c = FHE.asEuint64(5);
        FHE.allowThis(c);
        FHE.allowTransient(c, address(s));
        externalEuint64 e = externalEuint64.wrap(euint64.unwrap(c));
        s.createAllowance(someAgent, e, e, "", 1 days, uint48(block.timestamp + 1 days), 1);
        myCap = euint64.unwrap(c);
    }

    function confidentialTransferFrom(address, address, euint64) external returns (euint64) {
        FHE.allowTransient(euint64.wrap(myCap), msg.sender);
        return euint64.wrap(myCap);
    }
}
