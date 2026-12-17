// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Script, console2} from "forge-std/Script.sol";

import {Stipend} from "../src/Stipend.sol";
import {StipendFaucet} from "../src/StipendFaucet.sol";
import {IERC7984Legacy} from "../src/interfaces/IERC7984Legacy.sol";

/// @notice Deploys Stipend (pinned to cUSDCMock) and StipendFaucet on BNB Smart Chain testnet (chain 97) and writes
///         the addresses to deployments/97.json (override the path with DEPLOYMENT_OUT, e.g. for an anvil dry run).
///
///   forge script script/DeployStipend.s.sol --rpc-url bnb_smart_chain_testnet --broadcast --slow \
///     --with-gas-price 120000000 --priority-gas-price 120000000
///
/// The explicit prices are required on chain 97: forge's EIP-1559 estimate there (base fee 0) comes out at 1 wei, and
/// such a transaction never gets mined (docs/deployment.md, "Incident").
///
/// Set STIPEND_FAUCET=<address> to keep an existing faucet (checked to be bound to cUSDCMock) and deploy only Stipend.
///
/// Reads DEPLOYER_PRIVATE_KEY from the environment (the gitignored .env); the key is never logged.
/// Note: forge runs this function as a simulation before broadcasting, so the JSON is written even if the broadcast
/// then fails. Check the receipts (broadcast/…/run-latest.json) before trusting the file.
contract DeployStipend is Script {
    /// @dev cUSDCMock proxy on chain 97 (re-checked on chain in the feasibility spike, docs/fhevm-spike.md).
    address internal constant CUSDC_MOCK = 0xbD875FBC6048461f703691793049Da082CeF9e78;
    /// @dev 100 test dollars (6 decimals) per claim.
    uint256 internal constant FAUCET_AMOUNT = 100e6;

    function run() external returns (Stipend stipend, StipendFaucet faucet) {
        require(block.chainid == 97, "DeployStipend: chain 97 only");
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(pk);

        address existingFaucet = vm.envOr("STIPEND_FAUCET", address(0));

        vm.startBroadcast(pk);
        stipend = new Stipend(IERC7984Legacy(CUSDC_MOCK));
        if (existingFaucet == address(0)) faucet = new StipendFaucet(IERC7984Legacy(CUSDC_MOCK), FAUCET_AMOUNT);
        vm.stopBroadcast();

        if (existingFaucet != address(0)) {
            faucet = StipendFaucet(existingFaucet);
            require(address(faucet.token()) == CUSDC_MOCK, "existing faucet: wrong token");
            require(faucet.amount() == FAUCET_AMOUNT, "existing faucet: wrong amount");
        }

        require(address(stipend.token()) == CUSDC_MOCK, "token not pinned");

        string memory out =
            vm.envOr("DEPLOYMENT_OUT", string.concat("deployments/", vm.toString(block.chainid), ".json"));
        string memory k = "deployment";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeAddress(k, "deployer", deployer);
        vm.serializeAddress(k, "token", CUSDC_MOCK);
        vm.serializeAddress(k, "underlying", IERC7984Legacy(CUSDC_MOCK).underlying());
        vm.serializeUint(k, "faucetAmount", FAUCET_AMOUNT);
        vm.serializeAddress(k, "stipendFaucet", address(faucet));
        string memory json = vm.serializeAddress(k, "stipend", address(stipend));
        vm.writeJson(json, out);

        console2.log("Stipend       ", address(stipend));
        console2.log("StipendFaucet ", address(faucet));
        console2.log("written to    ", out);
    }
}
