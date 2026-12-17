// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Vm} from "forge-std/Vm.sol";

/// @notice Fork tests must never pass silently: without the RPC variable they fail in setUp with this message.
library ForkConfig {
    string internal constant RPC_ENV = "BNB_SMART_CHAIN_TESTNET_RPC_URL";

    function requireRpc(Vm vm) internal view {
        require(
            bytes(vm.envOr(RPC_ENV, string(""))).length != 0,
            "fork test: BNB_SMART_CHAIN_TESTNET_RPC_URL is not set. Set it (see .env.example) or run only the unit tests with FOUNDRY_PROFILE=unit"
        );
    }
}
