// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ebool, euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {Stipend} from "../../src/Stipend.sol";
import {StipendRFQ} from "../../src/StipendRFQ.sol";
import {StipendRFQTestBase} from "./StipendRFQTestBase.sol";

/// @notice Hardening phase 1 regression tests.
///         H-01: seller authorization over the whole RFQ lifecycle, operator rotation and role overlap.
///         H-02: each RFQ is bound to the allowance (and binding epoch) it was opened with; settleBy; allowance state.
contract StipendRFQAuthorizationTest is StipendRFQTestBase {
    // -- helpers ------------------------------------------------------------------------------------------------------

    function _one(address a) internal pure returns (address[] memory list) {
        list = new address[](1);
        list[0] = a;
    }

    function _approve(address who, bool approved) internal {
        vm.prank(owner);
        rfq.setSellers(_one(who), approved);
    }

    function _status(uint256 rfqId) internal view returns (StipendRFQ.Status st) {
        (st,,,,,) = rfq.getRfq(rfqId);
    }

    function _settleExpectRevert(uint256 rfqId, bytes memory err) internal {
        vm.prank(operator);
        vm.expectRevert(err);
        rfq.settle(rfqId);
    }

    function _openQuote3(uint64 a, uint64 b, uint64 c) internal returns (uint256 rfqId) {
        rfqId = _open(3, StipendRFQ.Pricing.FirstPrice);
        _quote(rfqId, 0, a);
        _quote(rfqId, 1, b);
        _quote(rfqId, 2, c);
    }

    function _assertNothingMoved(uint256 id) internal {
        assertEq(stipend.getAllowance(id).paymentsInPeriod, 0, "no Stipend payment slot used");
        (,, euint64 spent,) = stipend.getEncryptedState(id);
        assertEq(plaintextOf(spent), 0, "nothing spent");
        assertEq(_balance(owner), FUND, "owner balance untouched");
    }

    // =================================================================================================================
    // H-01: seller revocation
    // =================================================================================================================

    function test_H01_revokedSellerCannotQuote() public {
        uint256 rfqId = _open(3, StipendRFQ.Pricing.FirstPrice);
        _approve(s[1], false);
        assertFalse(rfq.isSellerAuthorized(rfqId, 1));
        (externalEuint64 h, bytes memory proof) = encryptUint64(5e6, address(rfq), s[1]);
        vm.prank(s[1]);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.SellerNotAuthorized.selector, rfqId, s[1]));
        rfq.submitQuote(rfqId, h, proof);
    }

    /// @dev The revoked seller holds the LOWEST quote. Silently dropping it would change the winner (and, under
    ///      second price, the price). Instead settle refuses, nothing moves, and the RFQ is cancelled and re-quoted.
    function test_H01_sellerRevokedAfterQuoting_settleRefusesThenCancelAndRequote() public {
        uint256 rfqId = _openQuote3(30e6, 20e6, 25e6);
        _approve(s[1], false);
        vm.warp(block.timestamp + 1 hours);
        _settleExpectRevert(rfqId, abi.encodeWithSelector(StipendRFQ.SellerNotAuthorized.selector, rfqId, s[1]));
        assertEq(uint8(_status(rfqId)), uint8(StipendRFQ.Status.Open), "stays open: only cancel is left");
        assertFalse(stipend.isInvoiceUsed(allowanceId, address(rfq), rfq.invoiceIdOf(rfqId)));
        _assertNothingMoved(allowanceId);

        vm.prank(operator);
        rfq.cancel(rfqId);

        // Re-quote without the revoked seller.
        address[] memory two = new address[](2);
        (two[0], two[1]) = (s[0], s[2]);
        vm.prank(operator);
        uint256 again = _openRaw(rfq, two, uint48(block.timestamp + 1 hours), StipendRFQ.Pricing.FirstPrice);
        (externalEuint64 h0, bytes memory p0) = encryptUint64(30e6, address(rfq), s[0]);
        vm.prank(s[0]);
        rfq.submitQuote(again, h0, p0);
        (externalEuint64 h2, bytes memory p2) = encryptUint64(25e6, address(rfq), s[2]);
        vm.prank(s[2]);
        rfq.submitQuote(again, h2, p2);
        _settle(again);
        assertEq(_balance(s[2]), 25e6, "the lowest authorized seller is paid");
        assertEq(_balance(s[1]), 0, "the revoked seller is never paid");
        assertEq(euint64.unwrap(token.confidentialBalanceOf(s[1])), bytes32(0), "never even touched");
    }

    function test_H01_revokedThenReapproved_isStillExcludedFromOlderRfqs() public {
        uint256 quoted = _open(3, StipendRFQ.Pricing.FirstPrice);
        _quote(quoted, 0, 30e6);
        _quote(quoted, 1, 20e6);
        uint256 silent = _open(3, StipendRFQ.Pricing.FirstPrice);
        uint64 epochBefore = rfq.sellerEpoch(s[1]);

        _approve(s[1], false);
        _approve(s[1], true);
        assertTrue(rfq.approvedSeller(s[1]));
        assertEq(rfq.sellerEpoch(s[1]), epochBefore + 2, "each change bumps the epoch");
        assertFalse(rfq.isSellerAuthorized(quoted, 1));
        assertFalse(rfq.isSellerAuthorized(silent, 1));

        // Cannot quote in an RFQ opened before the revoke...
        (externalEuint64 h, bytes memory proof) = encryptUint64(5e6, address(rfq), s[1]);
        vm.prank(s[1]);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.SellerNotAuthorized.selector, silent, s[1]));
        rfq.submitQuote(silent, h, proof);
        // ...and its earlier quote blocks the settlement of that RFQ.
        vm.warp(block.timestamp + 1 hours);
        _settleExpectRevert(quoted, abi.encodeWithSelector(StipendRFQ.SellerNotAuthorized.selector, quoted, s[1]));

        // A new RFQ takes it again.
        uint256 fresh = _open(3, StipendRFQ.Pricing.FirstPrice);
        assertTrue(rfq.isSellerAuthorized(fresh, 1));
        _quote(fresh, 1, 7e6);
        _quote(fresh, 0, 9e6);
        _settle(fresh);
        assertEq(_balance(s[1]), 7e6);
    }

    function test_H01_noOpApprovalChangesNothing() public {
        uint256 rfqId = _openQuote3(30e6, 20e6, 25e6);
        uint64 e = rfq.sellerEpoch(s[1]);
        _approve(s[1], true); // already approved
        assertEq(rfq.sellerEpoch(s[1]), e, "no epoch bump");
        _approve(outsider, false); // never approved
        assertEq(rfq.sellerEpoch(outsider), 0);
        _settle(rfqId);
        _assertOutcome(rfqId, 1, 20e6, 0);
    }

    /// @dev A seller revoked without having quoted changes neither the winner nor the price: settle goes on.
    function test_H01_revokedSilentSeller_doesNotBlockSettlement() public {
        uint256 rfqId = _open(3, StipendRFQ.Pricing.FirstPrice);
        _quote(rfqId, 0, 30e6);
        _quote(rfqId, 1, 20e6);
        _approve(s[2], false);
        _settle(rfqId);
        _assertOutcome(rfqId, 1, 20e6, 0);
        (,, ebool[] memory w, euint64[] memory payouts) = _enc(rfqId);
        assertEq(euint64.unwrap(payouts[2]), bytes32(0), "no transfer to the revoked silent seller");
        assertEq(ebool.unwrap(w[2]), bytes32(0));
    }

    /// @dev Fuzz over approval histories: settle succeeds iff no seller that quoted had its approval changed, and a
    ///      seller whose approval changed is never paid.
    function testFuzz_H01_noRevokedSellerIsEverPaid(uint8 actions, uint64 a, uint64 b, uint64 c) public {
        uint64[3] memory q = [uint64(bound(a, 1, 40e6)), uint64(bound(b, 1, 40e6)), uint64(bound(c, 1, 40e6))];
        uint256 rfqId = _openQuote3(q[0], q[1], q[2]);
        bool anyChanged;
        for (uint256 i = 0; i < 3; ++i) {
            uint8 act = (actions >> (2 * i)) & 3; // 0 none, 1 revoke, 2 revoke + re-approve, 3 no-op approve
            if (act == 1 || act == 2) {
                _approve(s[i], false);
                anyChanged = true;
            }
            if (act == 2) _approve(s[i], true);
            if (act == 3) _approve(s[i], true);
        }
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        if (anyChanged) {
            vm.expectPartialRevert(StipendRFQ.SellerNotAuthorized.selector);
            rfq.settle(rfqId);
            _assertNothingMoved(allowanceId);
        } else {
            rfq.settle(rfqId);
            uint256 w = q[0] <= q[1] && q[0] <= q[2] ? 0 : (q[1] <= q[2] ? 1 : 2);
            _assertOutcome(rfqId, int256(w), q[w], 0);
        }
    }

    // =================================================================================================================
    // H-01: operator rotation and role overlap
    // =================================================================================================================

    function test_H01_operatorCanNeverBeAnApprovedSeller() public {
        // An approved seller cannot become operator.
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidOperator.selector, s[0]));
        rfq.setOperator(s[0]);
        // The current operator cannot be approved.
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidSeller.selector, operator));
        rfq.setSellers(_one(operator), true);
        // Nor the owner, nor protocol addresses as operator.
        address[4] memory bad = [owner, address(rfq), address(stipend), address(token)];
        for (uint256 i = 0; i < bad.length; ++i) {
            vm.prank(owner);
            vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidOperator.selector, bad[i]));
            rfq.setOperator(bad[i]);
        }
    }

    /// @dev owner == operator would hand the AI agent's key the owner's grants (winner flags, receipts, caps).
    function test_H01_ownerAsOperatorIsRefused() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidOperator.selector, owner));
        new StipendRFQ(stipend, owner);
        vm.prank(owner);
        StipendRFQ none = new StipendRFQ(stipend, address(0)); // no operator: the owner runs RFQs itself
        assertEq(none.operator(), address(0));
    }

    /// @dev A seller that quoted, is revoked, and becomes the operator: it cannot settle its way to a payout. What
    ///      stops it is the approval epoch (the revoke), checked before the defence-in-depth operator check.
    function test_H01_revokedSellerRotatedToOperator_cannotBePaid() public {
        uint256 rfqId = _openQuote3(30e6, 20e6, 25e6);
        _approve(s[1], false);
        vm.prank(owner);
        rfq.setOperator(s[1]);
        assertEq(rfq.operator(), s[1]);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(s[1]);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.SellerNotAuthorized.selector, rfqId, s[1]));
        rfq.settle(rfqId);
        // The old operator lost every right.
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOwnerOrOperator.selector, operator));
        rfq.settle(rfqId);
        vm.prank(s[1]);
        rfq.cancel(rfqId);
        _assertNothingMoved(allowanceId);
    }

    /// @dev Rotation does not orphan RFQs: the new operator settles what the old one opened.
    function test_H01_operatorRotation_newOperatorSettles() public {
        uint256 rfqId = _openQuote3(30e6, 20e6, 25e6);
        address next = makeAddr("next-operator");
        vm.prank(owner);
        rfq.setOperator(next);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(next);
        rfq.settle(rfqId);
        _assertOutcome(rfqId, 1, 20e6, 0);
    }

    /// @dev Stipend grants receipts (and the caps) to the allowance's viewers. An operator or a seller that is also a
    ///      viewer would see what its role must not: open and settle refuse until the overlap is removed.
    function test_H01_viewerOverlap_operator() public {
        uint256 rfqId = _openQuote3(30e6, 20e6, 25e6);
        vm.prank(owner);
        stipend.addViewer(allowanceId, operator);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.RoleOverlap.selector, operator));
        _openRaw(rfq, _sellers(2), uint48(block.timestamp + 1 hours), StipendRFQ.Pricing.FirstPrice);
        vm.warp(block.timestamp + 1 hours);
        _settleExpectRevert(rfqId, abi.encodeWithSelector(StipendRFQ.RoleOverlap.selector, operator));

        vm.prank(owner);
        stipend.removeViewer(allowanceId, operator); // old grants stay; new receipts are no longer shared
        vm.prank(operator);
        rfq.settle(rfqId);
        (, euint64 received,,) = _enc(rfqId);
        assertFalse(_persist(received, operator), "operator not granted the new receipt");
    }

    function test_H01_viewerOverlap_seller() public {
        uint256 rfqId = _openQuote3(30e6, 20e6, 25e6);
        vm.prank(owner);
        stipend.addViewer(allowanceId, s[2]);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.RoleOverlap.selector, s[2]));
        _openRaw(rfq, _sellers(3), uint48(block.timestamp + 1 hours), StipendRFQ.Pricing.FirstPrice);
        vm.warp(block.timestamp + 1 hours);
        _settleExpectRevert(rfqId, abi.encodeWithSelector(StipendRFQ.RoleOverlap.selector, s[2]));
    }

    /// @dev Round 2, R2-L01: a SILENT invited seller made a viewer after open. Stipend would grant it the new
    ///      receipt (`received` = the paid price) at settlement, so settle refuses like for a quoting seller.
    ///      Only the owner can add viewers (no seller-induced denial of service); removing the viewer unblocks
    ///      the settlement and the receipt is then not granted to that seller.
    function test_R2L01_silentSellerMadeViewerAfterOpen_blocksSettle() public {
        vm.prank(operator);
        uint256 rfqId = _openRaw(rfq, _sellers(3), uint48(block.timestamp + 1 hours), StipendRFQ.Pricing.FirstPrice);
        _quote(rfqId, 0, 30e6);
        _quote(rfqId, 1, 20e6); // s[2] stays silent
        vm.prank(owner);
        stipend.addViewer(allowanceId, s[2]);
        vm.warp(block.timestamp + 1 hours);
        _settleExpectRevert(rfqId, abi.encodeWithSelector(StipendRFQ.RoleOverlap.selector, s[2]));

        vm.prank(owner);
        stipend.removeViewer(allowanceId, s[2]);
        vm.prank(operator);
        rfq.settle(rfqId);
        (, euint64 received,,) = _enc(rfqId);
        assertFalse(_persist(received, s[2]), "the silent seller is not granted the receipt");
        assertEq(plaintextOf(received), 20e6);
    }

    /// @dev R2-L01: a seller that is a FORMER viewer (removed before open) is not detectable on chain: open and settle
    ///      proceed, it gets no new receipt, but it keeps the caps it was granted until the owner rotates them.
    function test_R2L01_formerViewerSeller_keepsOldGrantsOnly() public {
        vm.startPrank(owner);
        stipend.addViewer(allowanceId, s[2]);
        stipend.removeViewer(allowanceId, s[2]);
        vm.stopPrank();
        (euint64 perTx,,,) = stipend.getEncryptedState(allowanceId);
        assertTrue(_persist(perTx, s[2]), "historical grant: the former viewer keeps the current caps");
        uint256 id = _run(StipendRFQ.Pricing.FirstPrice, _q3(30e6, 20e6, 25e6));
        (, euint64 received,,) = _enc(id);
        assertFalse(_persist(received, s[2]), "no new receipt");
        _updateCaps(allowanceId, 50e6, 200e6); // rotation
        (euint64 rotated,,,) = stipend.getEncryptedState(allowanceId);
        assertFalse(_persist(rotated, s[2]), "rotated caps are not shared with the former viewer");
    }

    // =================================================================================================================
    // H-02: allowance binding
    // =================================================================================================================

    /// @dev Rebinding to B invalidates an RFQ opened under A: it can never spend B (nor A).
    function test_H02_rebindInvalidatesOpenRfqs() public {
        uint256 a = allowanceId;
        uint256 rfqId = _openQuote3(30e6, 20e6, 25e6);
        (uint256 boundId, uint64 boundEpoch,,) = rfq.getRfqBinding(rfqId);
        assertEq(boundId, a);
        assertEq(boundEpoch, rfq.bindingEpoch());

        uint256 b = _createFor(50e6, 200e6, 10, false); // binds B
        assertEq(rfq.allowanceId(), b);
        vm.warp(block.timestamp + 1 hours);
        _settleExpectRevert(rfqId, abi.encodeWithSelector(StipendRFQ.AllowanceRebound.selector, rfqId));
        _assertNothingMoved(a);
        _assertNothingMoved(b);

        vm.prank(operator);
        rfq.cancel(rfqId);
        allowanceId = b;
        uint256 next = _run(StipendRFQ.Pricing.FirstPrice, _q3(30e6, 20e6, 25e6));
        (boundId,,,) = rfq.getRfqBinding(next);
        assertEq(boundId, b);
        _assertOutcome(next, 1, 20e6, 0);
        (,, euint64 spentA,) = stipend.getEncryptedState(a);
        assertEq(plaintextOf(spentA), 0, "A untouched");
    }

    /// @dev A -> B -> A: same allowance id again, but a new binding epoch. The old RFQ stays invalid.
    function test_H02_bindABA_oldRfqStaysInvalid() public {
        uint256 a = allowanceId;
        uint256 rfqId = _openQuote3(30e6, 20e6, 25e6);
        _createFor(50e6, 200e6, 10, false); // binds B
        vm.prank(owner);
        rfq.bindAllowance(a); // back to A
        assertEq(rfq.allowanceId(), a);
        vm.warp(block.timestamp + 1 hours);
        _settleExpectRevert(rfqId, abi.encodeWithSelector(StipendRFQ.AllowanceRebound.selector, rfqId));
        // Re-binding the SAME id is the O(1) "invalidate every open RFQ".
        uint256 other = _openQuote3(30e6, 20e6, 25e6);
        vm.prank(owner);
        rfq.bindAllowance(a);
        vm.warp(block.timestamp + 1 hours);
        _settleExpectRevert(other, abi.encodeWithSelector(StipendRFQ.AllowanceRebound.selector, other));
        _assertNothingMoved(a);
    }

    /// @dev Review L-1: an RFQ cut off by a re-bind refuses new quotes too (it could never settle).
    function test_H02_rebindAlsoStopsQuotes() public {
        uint256 rfqId = _open(3, StipendRFQ.Pricing.FirstPrice);
        vm.prank(owner);
        rfq.bindAllowance(allowanceId);
        (externalEuint64 h, bytes memory proof) = encryptUint64(5e6, address(rfq), s[0]);
        vm.prank(s[0]);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.AllowanceRebound.selector, rfqId));
        rfq.submitQuote(rfqId, h, proof);
        assertFalse(rfq.isSellerAuthorized(rfqId, 7), "out of range is false, not a panic");
    }

    /// @dev Review I-4: with Stipend's allowlist on and the escrow not on it, no RFQ can be opened.
    function test_H02_allowlistWithoutTheEscrowRefusesOpen() public {
        vm.prank(owner);
        stipend.setAllowlistEnabled(allowanceId, true);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.AllowanceNotUsable.selector, allowanceId));
        _openRaw(rfq, _sellers(2), uint48(block.timestamp + 1 hours), StipendRFQ.Pricing.FirstPrice);
    }

    function test_H02_settleBy() public {
        uint48 deadline = uint48(block.timestamp + 1 hours);
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidSettleBy.selector, deadline));
        rfq.openRfq(_sellers(2), deadline, deadline, StipendRFQ.Pricing.FirstPrice, 0, 0);
        uint48 tooLate = deadline + rfq.MAX_SETTLEMENT_WINDOW() + 1;
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidSettleBy.selector, tooLate));
        rfq.openRfq(_sellers(2), deadline, tooLate, StipendRFQ.Pricing.FirstPrice, 0, 0);
        uint256 rfqId = rfq.openRfq(_sellers(2), deadline, deadline + 10 minutes, StipendRFQ.Pricing.FirstPrice, 0, 0);
        uint256 other = rfq.openRfq(_sellers(2), deadline, deadline + 10 minutes, StipendRFQ.Pricing.FirstPrice, 0, 0);
        vm.stopPrank();
        _quote(rfqId, 0, 3e6);
        _quote(rfqId, 1, 4e6);
        _quote(other, 0, 3e6);
        vm.warp(deadline + 10 minutes);
        _settleExpectRevert(
            rfqId, abi.encodeWithSelector(StipendRFQ.SettlementExpired.selector, rfqId, deadline + 10 minutes)
        );
        vm.prank(operator);
        rfq.cancel(rfqId); // the only way out
        vm.warp(deadline + 10 minutes - 1); // back to the last second inside the window: still settles
        vm.prank(operator);
        rfq.settle(other);
        assertEq(_balance(s[0]), 3e6);
    }

    function test_H02_settleByCannotOutliveTheAllowance() public {
        uint256 shortLived = _createFull(owner, address(rfq), 50e6, 200e6, DAY, uint48(block.timestamp + 2 hours), 10);
        vm.prank(owner);
        rfq.bindAllowance(shortLived);
        uint48 deadline = uint48(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.AllowanceNotUsable.selector, shortLived));
        rfq.openRfq(_sellers(2), deadline, deadline + 1 hours + 1, StipendRFQ.Pricing.FirstPrice, 0, 0);
        vm.prank(operator);
        rfq.openRfq(_sellers(2), deadline, deadline + 1 hours, StipendRFQ.Pricing.FirstPrice, 0, 0); // == expiry: ok
    }

    function test_H02_pausedAllowance() public {
        uint256 rfqId = _openQuote3(30e6, 20e6, 25e6);
        vm.prank(owner);
        stipend.pause(allowanceId);
        // No new RFQ on a paused allowance.
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.AllowanceNotUsable.selector, allowanceId));
        _openRaw(rfq, _sellers(2), uint48(block.timestamp + 1 hours), StipendRFQ.Pricing.FirstPrice);
        // An open one waits (Stipend refuses publicly; nothing moves).
        vm.warp(block.timestamp + 1 hours);
        _settleExpectRevert(rfqId, abi.encodeWithSelector(Stipend.AllowancePaused.selector, allowanceId));
        assertEq(uint8(_status(rfqId)), uint8(StipendRFQ.Status.Open));
        vm.prank(owner);
        stipend.unpause(allowanceId);
        vm.prank(operator);
        rfq.settle(rfqId);
        _assertOutcome(rfqId, 1, 20e6, 0);
    }

    function test_H02_revokedAllowance() public {
        uint256 rfqId = _openQuote3(30e6, 20e6, 25e6);
        vm.prank(owner);
        stipend.revoke(allowanceId);
        vm.warp(block.timestamp + 1 hours);
        _settleExpectRevert(rfqId, abi.encodeWithSelector(Stipend.AllowanceRevoked.selector, allowanceId));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.AllowanceNotUsable.selector, allowanceId));
        _openRaw(rfq, _sellers(2), uint48(block.timestamp + 1 hours), StipendRFQ.Pricing.FirstPrice);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.AllowanceNotUsable.selector, allowanceId));
        rfq.bindAllowance(allowanceId);
        // Replacing the allowance does not resurrect the old RFQ on the new one.
        uint256 b = _createFor(50e6, 200e6, 10, false);
        _settleExpectRevert(rfqId, abi.encodeWithSelector(StipendRFQ.AllowanceRebound.selector, rfqId));
        _assertNothingMoved(b);
    }

    function test_H02_expiredAllowanceCannotBeBound() public {
        uint256 shortLived = _createFull(owner, address(rfq), 50e6, 200e6, DAY, uint48(block.timestamp + 1 hours), 10);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.AllowanceNotUsable.selector, shortLived));
        rfq.bindAllowance(shortLived);
    }

    /// @dev Rollover policy: the RFQ reserves nothing at open; a settlement after a period boundary is charged to the
    ///      NEW period (its budget, its payment counter, its tripwire state). Lifetime keeps adding up.
    function test_H02_settlementAfterRolloverIsChargedToTheNewPeriod() public {
        _run(StipendRFQ.Pricing.FirstPrice, _q3(30e6, 20e6, 25e6)); // period 0: 20 spent
        uint256 rfqId = _open(3, StipendRFQ.Pricing.FirstPrice);
        _quote(rfqId, 0, 40e6);
        _quote(rfqId, 1, 45e6);
        vm.warp(block.timestamp + DAY); // past the deadline and into period 1
        vm.prank(operator);
        rfq.settle(rfqId);
        Stipend.AllowanceInfo memory info = stipend.getAllowance(allowanceId);
        assertEq(info.paymentsInPeriod, 1, "counted in the new period");
        _assertOutcome(rfqId, 0, 40e6, 0, 20e6);
    }

    /// @dev Caps policy: the caps in force at settlement apply (Stipend semantics), not those at open.
    function test_H02_capsInForceAtSettlementApply() public {
        uint256 rfqId = _openQuote3(30e6, 20e6, 25e6);
        _updateCaps(allowanceId, 10e6, 200e6); // lowered after the quotes
        _settle(rfqId);
        _assertOutcome(rfqId, 1, 0, 0);
    }
}
