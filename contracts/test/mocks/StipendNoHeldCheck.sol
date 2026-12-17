// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {Impl} from "@fhevm/solidity/lib/Impl.sol";
import {Stipend} from "../../src/Stipend.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";

/// @notice TEST ONLY. Stipend whose `transferred` check lacks the clause "Stipend already holds it persistently"
///         (`Impl.persistAllowed(h, address(this))`). Every other clause of the deployed check is kept. Used to show
///         that this clause is load-bearing (`test_R1c_*`).
contract StipendNoHeldCheck is Stipend {
    constructor(IERC7984Legacy token_) Stipend(token_) {}

    function _checkTransferred(euint64 transferred) internal view override {
        bytes32 h = euint64.unwrap(transferred);
        if (h == bytes32(0) || !Impl.persistAllowed(h, address(token)) || !FHE.isAllowed(transferred, address(this))) {
            revert UntrustedTransferred(h);
        }
    }
}
