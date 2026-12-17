// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {Impl} from "@fhevm/solidity/lib/Impl.sol";
import {Stipend} from "../../src/Stipend.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";

/// @notice TEST ONLY. Stipend with the first G1 version of the `transferred` check (refuse only handles Stipend holds
///         persistently). Used to show the review finding R1 is real: a token returning a transient intermediate such
///         as `room` passed that check and the agent could decrypt it.
contract StipendOldCheck is Stipend {
    constructor(IERC7984Legacy token_) Stipend(token_) {}

    function _checkTransferred(euint64 transferred) internal view override {
        bytes32 h = euint64.unwrap(transferred);
        if (h == bytes32(0) || !FHE.isAllowed(transferred, address(this)) || Impl.persistAllowed(h, address(this))) {
            revert UntrustedTransferred(h);
        }
    }
}
