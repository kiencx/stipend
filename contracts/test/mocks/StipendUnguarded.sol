// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64} from "@fhevm/solidity/lib/FHE.sol";
import {Stipend} from "../../src/Stipend.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";

/// @notice TEST ONLY. Stipend with the `transferred` check removed, to show that the malicious-token test fails for
///         the right reason: without the check the attacker's agent really does gain access to the victim's cap.
contract StipendUnguarded is Stipend {
    constructor(IERC7984Legacy token_) Stipend(token_) {}

    function _checkTransferred(euint64) internal view override {}
}
