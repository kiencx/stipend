// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {StipendTestBase} from "./StipendTestBase.sol";
import {Stipend} from "../../src/Stipend.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";
import {OwnerCapToken} from "../mocks/OwnerCapToken.sol";
import {StipendNoHeldCheck} from "../mocks/StipendNoHeldCheck.sol";

/// @notice Finding R1c (docs/security-review.md): pins the clause `Impl.persistAllowed(h, address(this))` of `_checkTransferred`. A token that
///         owns an allowance on Stipend holds its cap persistently, and so does Stipend; returning that cap as
///         `transferred` passes every other clause.
contract StipendSecurityR1cTest is StipendTestBase {
    function _arm(Stipend s, OwnerCapToken t) internal returns (uint256 id, externalEuint64 h, bytes memory proof) {
        t.setup(s, makeAddr("tokenAgent"));
        stipend = s;
        id = _createFull(owner, agent, 50e6, 120e6, DAY, uint48(block.timestamp + 30 days), 10);
        (h, proof) = encryptUint64(1e6, address(s), agent);
    }

    function test_R1c_tokenReturningItsOwnCapHeldByBothIsRefused() public {
        OwnerCapToken t = new OwnerCapToken();
        Stipend s = new Stipend(IERC7984Legacy(address(t)));
        (uint256 id, externalEuint64 h, bytes memory proof) = _arm(s, t);
        bytes32 cap = t.myCap();
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.UntrustedTransferred.selector, cap));
        s.pay(id, merchant, h, proof, bytes32(0));
    }

    /// @dev The test above fails for the right reason: without the clause the payment goes through and the cap of the
    ///      token's allowance is granted to the paying agent.
    function test_R1c_withoutTheClauseTheAgentGetsTheCap() public {
        OwnerCapToken t = new OwnerCapToken();
        Stipend s = Stipend(address(new StipendNoHeldCheck(IERC7984Legacy(address(t)))));
        (uint256 id, externalEuint64 h, bytes memory proof) = _arm(s, t);
        vm.prank(agent);
        euint64 r = s.pay(id, merchant, h, proof, bytes32(0));
        assertEq(euint64.unwrap(r), t.myCap(), "the returned receipt is the token's cap");
        assertEq(this.decryptExternally(r, address(s), agentKey), 5, "agent decrypts a cap Stipend holds");
    }
}
