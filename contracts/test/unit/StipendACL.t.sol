// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {IACL} from "@fhevm/forge/interfaces/IACL.sol";

import {StipendTestBase} from "./StipendTestBase.sol";
import {Stipend} from "../../src/Stipend.sol";
import {HandleFormula} from "../mocks/HandleFormula.sol";

/// @notice Who can decrypt what (the table in contracts/README.md), positive and negative, per role and
///         per handle, through the KMS verifier's user-decryption checks (persistent ACL of BOTH the user and the
///         decryption context). Contexts: caps and accumulators with Stipend, `transferred` with the token.
contract StipendACLTest is StipendTestBase {
    uint256 internal id;
    euint64 internal receipt;

    function setUp() public override {
        super.setUp();
        id = _create(50e6, 120e6);
        vm.prank(owner);
        stipend.addViewer(id, viewer);
        receipt = _pay(id, 30e6);
    }

    function _stateHandles() internal view returns (euint64[4] memory hs) {
        (hs[0], hs[1], hs[2], hs[3]) = stipend.getEncryptedState(id);
    }

    // -- the full matrix after create + addViewer + one payment ------------------------------------------------------

    function test_matrix_owner() public {
        euint64[4] memory hs = _stateHandles();
        _assertDecrypts(hs[0], address(stipend), ownerKey, 50e6, "owner perTxCap");
        _assertDecrypts(hs[1], address(stipend), ownerKey, 120e6, "owner periodCap");
        _assertDecrypts(hs[2], address(stipend), ownerKey, 30e6, "owner spentInPeriod");
        _assertDecrypts(hs[3], address(stipend), ownerKey, 30e6, "owner lifetimeSpent");
        _assertDecrypts(receipt, address(token), ownerKey, 30e6, "owner transferred (token context)");
    }

    function test_matrix_viewer() public {
        euint64[4] memory hs = _stateHandles();
        _assertDecrypts(hs[0], address(stipend), viewerKey, 50e6, "viewer perTxCap");
        _assertDecrypts(hs[1], address(stipend), viewerKey, 120e6, "viewer periodCap");
        _assertDecrypts(hs[2], address(stipend), viewerKey, 30e6, "viewer spentInPeriod");
        _assertDecrypts(hs[3], address(stipend), viewerKey, 30e6, "viewer lifetimeSpent");
        _assertDecrypts(receipt, address(token), viewerKey, 30e6, "viewer transferred (token context)");
    }

    function test_matrix_agent() public {
        euint64[4] memory hs = _stateHandles();
        _assertDecrypts(receipt, address(token), agentKey, 30e6, "agent reads its own receipt");
        _assertAgentLocksOutOfCaps("after one payment");
        _assertRefused(hs[2], address(stipend), agentKey, "agent spentInPeriod (ACL)");
        _assertRefused(hs[3], address(stipend), agentKey, "agent lifetimeSpent (ACL)");
    }

    function test_matrix_merchant() public {
        euint64[4] memory hs = _stateHandles();
        _assertDecrypts(receipt, address(token), merchantKey, 30e6, "merchant reads what it received");
        for (uint256 i = 0; i < 4; i++) {
            _assertRefused(hs[i], address(stipend), merchantKey, "merchant on Stipend state");
            _assertRefused(hs[i], address(token), merchantKey, "merchant on Stipend state, token context");
        }
    }

    function test_matrix_otherMerchantAndOutsider() public {
        euint64[4] memory hs = _stateHandles();
        uint256[2] memory keys = [merchant2Key, outsiderKey];
        for (uint256 k = 0; k < 2; k++) {
            _assertRefused(receipt, address(token), keys[k], "stranger on transferred");
            for (uint256 i = 0; i < 4; i++) {
                _assertRefused(hs[i], address(stipend), keys[k], "stranger on Stipend state");
            }
        }
    }

    function test_contexts_stipendKeepsNoPersistentAccessToReceipts() public view {
        assertFalse(_persist(receipt, address(stipend)), "Stipend: transient only on transferred");
        assertTrue(_persist(receipt, address(token)), "token holds the receipt");
        euint64[4] memory hs = _stateHandles();
        for (uint256 i = 0; i < 4; i++) {
            assertTrue(_persist(hs[i], address(stipend)), "Stipend holds caps and accumulators");
            assertFalse(_persist(hs[i], address(token)), "the token never gets Stipend state");
        }
    }

    function test_contexts_receiptNotDecryptableWithStipendContext() public {
        // Documented for the SDK: `transferred` must be decrypted with the TOKEN as contractAddress.
        _assertRefused(receipt, address(stipend), merchantKey, "merchant, wrong context");
        _assertRefused(receipt, address(stipend), agentKey, "agent, wrong context");
    }

    // -- the headline property: the agent never gets a cap -----------------------------------------------------------

    function _assertAgentLocksOutOfCaps(string memory when) internal {
        (euint64 perTx, euint64 period) = _caps(id);
        IACL a = IACL(acl);
        assertFalse(a.persistAllowed(euint64.unwrap(perTx), agent), string.concat("persist perTx ", when));
        assertFalse(a.persistAllowed(euint64.unwrap(period), agent), string.concat("persist period ", when));
        assertFalse(a.isAllowed(euint64.unwrap(perTx), agent), string.concat("isAllowed perTx ", when));
        assertFalse(a.isAllowed(euint64.unwrap(period), agent), string.concat("isAllowed period ", when));
        _assertRefused(perTx, address(stipend), agentKey, string.concat("agent perTx ", when));
        _assertRefused(period, address(stipend), agentKey, string.concat("agent period ", when));
        _assertRefused(perTx, address(token), agentKey, string.concat("agent perTx token ctx ", when));
        _assertRefused(period, address(token), agentKey, string.concat("agent period token ctx ", when));
    }

    function test_agentNeverGetsCaps_acrossLifecycle() public {
        _assertAgentLocksOutOfCaps("after create");
        _updateCaps(id, 40e6, 90e6);
        _assertAgentLocksOutOfCaps("after updateCaps");
        _pay(id, 10e6);
        _pay(id, 999e6);
        _assertAgentLocksOutOfCaps("after in-cap and refused payments");
        vm.warp(block.timestamp + DAY);
        _pay(id, 1e6);
        _assertAgentLocksOutOfCaps("after rollover");
        address v2 = makeAddr("v2");
        vm.startPrank(owner);
        stipend.addViewer(id, v2);
        stipend.removeViewer(id, viewer);
        stipend.pause(id);
        stipend.unpause(id);
        vm.stopPrank();
        _assertAgentLocksOutOfCaps("after viewer changes and pause");
        vm.prank(owner);
        stipend.revoke(id);
        _assertAgentLocksOutOfCaps("after revoke");
    }

    function test_agentNeverGetsCaps_evenWhenOwnerTriesToAddItAsViewer() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Stipend.InvalidViewer.selector, agent));
        stipend.addViewer(id, agent);
        _assertAgentLocksOutOfCaps("after refused addViewer(agent)");
    }

    // -- viewers over time --------------------------------------------------------------------------------------------

    function test_viewer_removedKeepsOldButNotNewHandles() public {
        euint64[4] memory old = _stateHandles();
        vm.prank(owner);
        stipend.removeViewer(id, viewer);

        // Old handles: ACL grants cannot be withdrawn (documented in contracts/README.md, Viewers).
        _assertDecrypts(old[1], address(stipend), viewerKey, 120e6, "old periodCap still readable");
        _assertDecrypts(receipt, address(token), viewerKey, 30e6, "old receipt still readable");

        euint64 newReceipt = _pay(id, 5e6);
        _updateCaps(id, 7e6, 8e6);
        euint64[4] memory hs = _stateHandles();
        _assertRefused(newReceipt, address(token), viewerKey, "new receipt");
        for (uint256 i = 0; i < 4; i++) {
            _assertRefused(hs[i], address(stipend), viewerKey, "new state after removal");
        }
        // owner unaffected
        _assertDecrypts(hs[2], address(stipend), ownerKey, 35e6, "owner spent");
    }

    function test_viewer_addedLaterGetsCurrentStateAndFutureReceiptsOnly() public {
        (address late, uint256 lateKey) = makeAddrAndKey("lateViewer");
        vm.prank(owner);
        stipend.addViewer(id, late);
        euint64[4] memory hs = _stateHandles();
        _assertDecrypts(hs[0], address(stipend), lateKey, 50e6, "current perTxCap");
        _assertDecrypts(hs[1], address(stipend), lateKey, 120e6, "current periodCap");
        _assertDecrypts(hs[2], address(stipend), lateKey, 30e6, "current spentInPeriod");
        _assertDecrypts(hs[3], address(stipend), lateKey, 30e6, "current lifetimeSpent");
        // Design decision: Stipend keeps no persistent access to receipts, so it cannot share past ones.
        _assertRefused(receipt, address(token), lateKey, "past receipt");
        euint64 next = _pay(id, 2e6);
        _assertDecrypts(next, address(token), lateKey, 2e6, "future receipt");
    }

    function test_viewer_getsNewCapsAndAccumulatorsAfterUpdatesAndRollover() public {
        _updateCaps(id, 11e6, 22e6);
        vm.warp(block.timestamp + DAY);
        _pay(id, 3e6);
        euint64[4] memory hs = _stateHandles();
        _assertDecrypts(hs[0], address(stipend), viewerKey, 11e6, "updated perTxCap");
        _assertDecrypts(hs[1], address(stipend), viewerKey, 22e6, "updated periodCap");
        _assertDecrypts(hs[2], address(stipend), viewerKey, 3e6, "spent after rollover");
        _assertDecrypts(hs[3], address(stipend), viewerKey, 33e6, "lifetime");
    }

    // -- handle collisions (spike finding) -------------------------------------------------------------------------------

    function test_collision_neverFundedMerchant_accumulatorsDifferFromBalance() public {
        // `merchant2` has never held a balance: its first balance is the token's add(uninitialised, transferred).
        uint256 id2 = _create(50e6, 120e6);
        _payTo(id2, agent, merchant2, 25e6, _nextInvoice());
        (euint64 spent, euint64 lifetime) = _spent(id2);
        euint64 bal = token.confidentialBalanceOf(merchant2);
        assertTrue(euint64.unwrap(spent) != euint64.unwrap(bal), "spentInPeriod != merchant balance");
        assertTrue(euint64.unwrap(lifetime) != euint64.unwrap(bal), "lifetimeSpent != merchant balance");
        assertFalse(_persist(spent, merchant2), "merchant has no ACL entry on spent");
        _assertRefused(spent, address(stipend), merchant2Key, "merchant on spent");
        _assertDecrypts(bal, address(token), merchant2Key, 25e6, "merchant reads its balance");
        _assertRefused(bal, address(token), ownerKey, "owner cannot read the merchant balance");
    }

    function test_collision_allowancesCreatedInSameBlockHaveDistinctAccumulators() public {
        // Seeding with sub(periodCap, periodCap) makes every allowance's accumulator chain its own.
        uint256 a1 = _create(1, 1);
        uint256 a2 = _create(1, 1);
        (euint64 s1,) = _spent(a1);
        (euint64 s2,) = _spent(a2);
        assertTrue(euint64.unwrap(s1) != euint64.unwrap(s2), "distinct zero seeds");
        assertFalse(_persist(s1, agent), "agent has no entry on the seed");
    }

    function test_collision_accumulatorsUseAmountFirstOperandOrder() public {
        // Pins `add(transferred, acc)`. With the per-allowance seed the order alone cannot collide with the token's
        // `add(balance, transferred)`, but the order is still a stated mitigation, so a swap must fail a test.
        (euint64 prevSpent, euint64 prevLifetime) = _spent(id);
        euint64 t = _pay(id, 4e6);
        (euint64 spent, euint64 lifetime) = _spent(id);
        bytes32 amountFirst = HandleFormula.binary(
            HandleFormula.OP_ADD, euint64.unwrap(t), euint64.unwrap(prevSpent), HandleFormula.TYPE_UINT64, acl
        );
        bytes32 accFirst = HandleFormula.binary(
            HandleFormula.OP_ADD, euint64.unwrap(prevSpent), euint64.unwrap(t), HandleFormula.TYPE_UINT64, acl
        );
        assertEq(euint64.unwrap(spent), amountFirst, "spentInPeriod = add(transferred, spent)");
        assertTrue(euint64.unwrap(spent) != accFirst);
        assertEq(
            euint64.unwrap(lifetime),
            HandleFormula.binary(
                HandleFormula.OP_ADD, euint64.unwrap(t), euint64.unwrap(prevLifetime), HandleFormula.TYPE_UINT64, acl
            ),
            "lifetimeSpent = add(transferred, lifetime)"
        );
    }
}
