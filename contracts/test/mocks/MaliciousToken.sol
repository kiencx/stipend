// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Stipend} from "../../src/Stipend.sol";

/// @title MaliciousToken
/// @notice A token that does not move funds and returns whatever handle it is told to as `transferred`. It models
///         a hostile token, or a hostile upgrade of the (upgradeable) pinned token, that tries to make Stipend grant
///         the agent access to a handle Stipend holds for ANOTHER allowance (for example the victim's period cap).
contract MaliciousToken is ZamaBscConfig {
    enum Mode {
        EchoApproved, // keeps `approved` (allowThis, like the real token does with `transferred`) and returns it: harmless
        ReturnHandle, // returns `evilHandle`
        Reenter // calls back into Stipend.pay
    }

    Mode public mode;
    bytes32 public evilHandle;
    Stipend public target;

    function setMode(Mode m, bytes32 h) external {
        mode = m;
        evilHandle = h;
    }

    function setTarget(Stipend s) external {
        target = s;
    }

    function confidentialTransferFrom(address, address to, euint64 amount) external returns (euint64) {
        if (mode == Mode.ReturnHandle) return euint64.wrap(evilHandle);
        if (mode == Mode.Reenter) {
            target.pay(1, to, externalEuint64.wrap(bytes32(0)), "", bytes32(uint256(0xdead)));
        }
        if (mode == Mode.EchoApproved) FHE.allowThis(amount);
        return amount;
    }
}
