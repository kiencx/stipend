// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ebool, euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {FhevmHCUMeter} from "@fhevm/forge/IFhevm.sol";

import {Stipend} from "../../src/Stipend.sol";
import {StipendRFQ} from "../../src/StipendRFQ.sol";
import {MockConfidentialToken} from "../mocks/MockConfidentialToken.sol";
import {StipendRFQTestBase} from "./StipendRFQTestBase.sol";

/// @notice Hardening phase 3: pricing policy (first price by default), quorum, zero-price policy, business-order
///         idempotency, and escrow safety (L-04). Runs under the DEFAULT owner policy (quorum 2, operator first
///         price only), unlike the spike-era suites.
contract StipendRFQEconomicsTest is StipendRFQTestBase {
    StipendRFQ.Pricing internal constant FP = StipendRFQ.Pricing.FirstPrice;
    StipendRFQ.Pricing internal constant SP = StipendRFQ.Pricing.SecondPrice;

    function setUp() public override {
        super.setUp();
        vm.prank(owner);
        rfq.setPolicy(2, false); // back to the defaults
    }

    function _openAs(address who, uint256 n, StipendRFQ.Pricing pricing, bytes32 orderRef) internal returns (uint256) {
        uint48 deadline = uint48(block.timestamp + 1 hours);
        vm.prank(who);
        return rfq.openRfq(_sellers(n), deadline, deadline + 1 days, pricing, keccak256("spec"), orderRef);
    }

    function _status(uint256 id) internal view returns (StipendRFQ.Status st) {
        (st,,,,,) = rfq.getRfq(id);
    }

    // =================================================================================================================
    // 3.1 Pricing: first price is the default, second price is an owner opt-in for the operator
    // =================================================================================================================

    function test_defaults() public {
        vm.prank(owner);
        StipendRFQ fresh = new StipendRFQ(stipend, operator);
        assertEq(fresh.minQuotes(), 2, "quorum 2 by default");
        assertFalse(fresh.operatorMaySecondPrice(), "operator: first price only by default");
        assertEq(uint8(StipendRFQ.Pricing.SecondPrice), 0, "enum ABI unchanged");
        assertEq(uint8(StipendRFQ.Pricing.FirstPrice), 1, "enum ABI unchanged");
    }

    function test_pricing_operatorNeedsTheOwnersOptInForSecondPrice() public {
        uint48 deadline = uint48(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.PricingNotAllowed.selector, SP));
        rfq.openRfq(_sellers(2), deadline, deadline + 1 days, SP, 0, 0);
        _openAs(owner, 2, SP, 0); // the owner always may
        _openAs(operator, 2, FP, 0);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOwner.selector, operator));
        rfq.setPolicy(2, true); // the operator cannot opt itself in
        vm.prank(owner);
        rfq.setPolicy(2, true);
        _openAs(operator, 2, SP, 0);
    }

    // =================================================================================================================
    // 3.2 Quorum
    // =================================================================================================================

    function test_quorum_zeroQuotes() public {
        uint256 id = _openAs(operator, 3, FP, 0);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NoQuotes.selector, id));
        rfq.settle(id);
    }

    function test_quorum_oneQuoteRefusedByDefault_silentSellersDoNotCount() public {
        uint256 id = _openAs(operator, 3, FP, 0);
        _quote(id, 1, 8e6);
        _quote(id, 1, 7e6); // a replacement does not count twice
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.QuorumNotMet.selector, id, 1, 2));
        rfq.settle(id);
        assertEq(stipend.getAllowance(allowanceId).paymentsInPeriod, 0, "nothing paid");
    }

    function test_quorum_twoAndThreeQuotesSettle() public {
        uint256 a = _openAs(operator, 3, FP, 0);
        _quote(a, 0, 9e6);
        _quote(a, 2, 8e6);
        uint256 b = _openAs(operator, 3, FP, 0);
        _quote(b, 0, 9e6);
        _quote(b, 1, 7e6);
        _quote(b, 2, 8e6);
        vm.warp(block.timestamp + 1 hours);
        vm.startPrank(operator);
        rfq.settle(a);
        rfq.settle(b);
        vm.stopPrank();
        assertEq(_balance(s[2]), 8e6);
        assertEq(_balance(s[1]), 7e6);
    }

    function test_quorum_singleSellerFallbackIsAnOwnerOptIn() public {
        uint256 id = _openAs(operator, 2, FP, 0);
        _quote(id, 0, 8e6);
        vm.prank(owner);
        rfq.setPolicy(1, false);
        // Opened under quorum 2: the larger of (at open, now) applies, so the owner's later relaxation does not
        // reach an RFQ opened before it.
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.QuorumNotMet.selector, id, 1, 2));
        rfq.settle(id);
        // Opened under quorum 1: a single quote settles.
        uint256 single = _openAs(operator, 2, FP, 0);
        _quote(single, 1, 6e6);
        _settle(single);
        assertEq(_balance(s[1]), 6e6);
        (uint8 atOpen,) = rfq.getRfqPolicy(single);
        assertEq(atOpen, 1);
    }

    function test_quorum_ownerTighteningAppliesToOpenRfqs() public {
        vm.prank(owner);
        rfq.setPolicy(1, false);
        uint256 id = _openAs(operator, 3, FP, 0);
        _quote(id, 0, 8e6);
        _quote(id, 1, 9e6);
        vm.prank(owner);
        rfq.setPolicy(3, false);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.QuorumNotMet.selector, id, 2, 3));
        rfq.settle(id);
    }

    function test_quorum_unreachableAndInvalidPolicy() public {
        vm.prank(owner);
        rfq.setPolicy(3, false);
        uint48 deadline = uint48(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.QuorumUnreachable.selector, 2, 3));
        rfq.openRfq(_sellers(2), deadline, deadline + 1 days, FP, 0, 0);
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidPolicy.selector, 0));
        rfq.setPolicy(0, false);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidPolicy.selector, 4));
        rfq.setPolicy(4, false);
        vm.stopPrank();
    }

    function test_quorum_expiredRfqCannotSettle() public {
        uint256 id = _openAs(operator, 2, FP, 0);
        _quote(id, 0, 8e6);
        _quote(id, 1, 9e6);
        vm.warp(block.timestamp + 1 hours + 1 days);
        vm.prank(operator);
        vm.expectPartialRevert(StipendRFQ.SettlementExpired.selector);
        rfq.settle(id);
    }

    // =================================================================================================================
    // 3.3 Zero-price policy: a paid winner always receives >= MIN_PRICE (1 unit)
    // =================================================================================================================

    function test_zeroPrice_firstPrice_winnerOfZeroIsPaidOneUnit() public {
        uint256 id = _openAs(operator, 2, FP, 0);
        _quote(id, 0, 0);
        _quote(id, 1, 5e6);
        _settle(id);
        (, euint64 received, ebool[] memory w, euint64[] memory payouts) = _enc(id);
        assertEq(decrypt(payouts[0], address(token), sk[0]), 1, "paid 1 unit, never an ambiguous 0");
        assertEq(decrypt(received, address(token), ownerKey), 1);
        assertTrue(decrypt(w[0], address(rfq), ownerKey));
    }

    function test_zeroPrice_secondPrice_allZero() public {
        uint256 id = _openAs(owner, 3, SP, 0);
        _quote(id, 0, 0);
        _quote(id, 1, 0);
        _quote(id, 2, 0);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(owner); // the operator may not settle a second-price RFQ under the default policy
        rfq.settle(id);
        (,,, euint64[] memory payouts) = _enc(id);
        assertEq(decrypt(payouts[0], address(token), sk[0]), 1, "tie to index 0, paid max(p2, 1)");
        assertEq(decrypt(payouts[1], address(token), sk[1]), 0);
    }

    /// @dev `received == 0` now means exactly "not paid": a cap refused even the 1-unit minimum.
    function test_zeroPrice_capZeroRefusesEvenOneUnit() public {
        _updateCaps(allowanceId, 0, 200e6);
        uint256 id = _openAs(operator, 2, FP, 0);
        _quote(id, 0, 0);
        _quote(id, 1, 3e6);
        _settle(id);
        (, euint64 received,, euint64[] memory payouts) = _enc(id);
        assertEq(decrypt(received, address(token), ownerKey), 0);
        assertEq(decrypt(payouts[0], address(token), sk[0]), 0);
    }

    /// @dev The policy adds no plaintext branch: HCU (and depth) are the same for a zero and a non-zero price, paid
    ///      or refused.
    function test_zeroPrice_hcuIndependentOfTheValue() public {
        _run(FP, _q2(1, 1)); // warm the sellers' balances
        uint64[2][3] memory cases = [[uint64(0), 5e6], [uint64(7e6), 5e6], [uint64(70e6), 60e6]];
        uint256 ref;
        uint256 refDepth;
        for (uint256 c = 0; c < cases.length; ++c) {
            uint256 id = _openAs(operator, 2, FP, 0);
            _quote(id, 0, cases[c][0]);
            _quote(id, 1, cases[c][1]);
            vm.warp(block.timestamp + 1 hours);
            resetHCU();
            vm.prank(operator);
            rfq.settle(id);
            FhevmHCUMeter memory m = lastHCU();
            if (c == 0) (ref, refDepth) = (m.transaction, m.maxHandle);
            assertEq(m.transaction, ref, "HCU tx");
            assertEq(m.maxHandle, refDepth, "HCU depth");
        }
    }

    // =================================================================================================================
    // 3.4 Duplicate business orders
    // =================================================================================================================

    function test_orders_duplicateRefusedWhileOpenOrSettled() public {
        bytes32 ref = keccak256("order-42");
        uint256 id = _openAs(operator, 2, FP, ref);
        assertEq(rfq.rfqOfOrder(ref), id);
        uint48 deadline = uint48(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.DuplicateOrder.selector, ref, id));
        rfq.openRfq(_sellers(2), deadline, deadline + 1 days, FP, keccak256("spec"), ref); // accidental double

        _quote(id, 0, 5e6);
        _quote(id, 1, 6e6);
        _settle(id);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.DuplicateOrder.selector, ref, id));
        rfq.openRfq(_sellers(2), uint48(block.timestamp + 1 hours), uint48(block.timestamp + 2 hours), FP, 0, ref);
    }

    function test_orders_cancelFreesTheReference_requote() public {
        bytes32 ref = keccak256("order-43");
        uint256 id = _openAs(operator, 2, FP, ref);
        vm.prank(operator);
        rfq.cancel(id);
        assertEq(rfq.rfqOfOrder(ref), 0);
        uint256 again = _openAs(operator, 2, FP, ref);
        assertEq(rfq.rfqOfOrder(ref), again);
    }

    /// @dev A failed settlement (Stipend refused publicly) leaves the RFQ open, still holding the reference: no
    ///      second RFQ for the same order until it is cancelled.
    function test_orders_failedSettlementKeepsTheReference() public {
        bytes32 ref = keccak256("order-44");
        uint256 id = _openAs(operator, 2, FP, ref);
        _quote(id, 0, 5e6);
        _quote(id, 1, 6e6);
        vm.prank(owner);
        stipend.pause(allowanceId);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Stipend.AllowancePaused.selector, allowanceId));
        rfq.settle(id);
        assertEq(rfq.rfqOfOrder(ref), id);
    }

    /// @dev A settlement the caps refused (paid 0) holds the reference. Only the owner, who can see `received`, may
    ///      release it for a re-quote; the operator cannot tell paid from refused and must not re-buy on its own.
    function test_orders_refusedSettlement_ownerReleases() public {
        _updateCaps(allowanceId, 1e6, 200e6);
        bytes32 ref = keccak256("order-45");
        uint256 id = _openAs(operator, 2, FP, ref);
        _quote(id, 0, 5e6);
        _quote(id, 1, 6e6);
        _settle(id);
        (, euint64 received,,) = _enc(id);
        assertEq(decrypt(received, address(token), ownerKey), 0, "refused");
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOwner.selector, operator));
        rfq.releaseOrder(ref, id);
        vm.prank(owner);
        rfq.releaseOrder(ref, id);
        _openAs(operator, 2, FP, ref);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.OrderNotHeld.selector, keccak256("never")));
        rfq.releaseOrder(keccak256("never"), id);
    }

    /// @dev Intentional repeat purchases: the same specHash many times, without a reference or with distinct ones.
    function test_orders_repeatPurchasesOfTheSameSpec() public {
        _openAs(operator, 2, FP, 0);
        _openAs(operator, 2, FP, 0);
        _openAs(operator, 2, FP, keccak256("order-1"));
        _openAs(operator, 2, FP, keccak256("order-2"));
    }

    // =================================================================================================================
    // 3.5 Escrow safety
    // =================================================================================================================

    /// @dev One Stipend.pay per settlement, payouts summing to `received`, escrow balance unchanged, no double settle.
    function test_escrow_onePaymentSumOfForwardsAndNoDoubleSettle() public {
        uint256 id = _openAs(operator, 3, FP, 0);
        _quote(id, 0, 9e6);
        _quote(id, 1, 7e6);
        _quote(id, 2, 8e6);
        vm.warp(block.timestamp + 1 hours);
        vm.expectCall(address(stipend), abi.encodeWithSelector(Stipend.pay.selector), 1);
        vm.prank(operator);
        rfq.settle(id);
        (, euint64 received,, euint64[] memory payouts) = _enc(id);
        uint256 sum;
        for (uint256 i = 0; i < 3; ++i) {
            sum += plaintextOf(payouts[i]);
        }
        assertEq(sum, plaintextOf(received), "sum of forwards == received");
        assertEq(sum, 7e6);
        assertEq(_balance(address(rfq)), 0);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOpen.selector, id));
        rfq.settle(id);
        assertEq(stipend.getAllowance(allowanceId).paymentsInPeriod, 1);
    }

    /// @dev L-04: a direct deposit sits in the escrow untouched by settlements, and only the owner can move it, only
    ///      to itself.
    function test_escrow_strayDepositRecoveredByTheOwnerOnly() public {
        vm.prank(owner);
        vm.expectRevert(StipendRFQ.NothingToRecover.selector);
        rfq.recoverStrayBalance();

        _fund(outsider, 77e6);
        euint64 bal = token.confidentialBalanceOf(outsider);
        vm.prank(outsider);
        token.confidentialTransfer(address(rfq), bal);
        uint256 id = _run(FP, _q2(5e6, 6e6));
        assertEq(_balance(address(rfq)), 77e6, "settlement leaves the deposit alone");
        (,,, euint64[] memory payouts) = _enc(id);
        assertEq(decrypt(payouts[0], address(token), sk[0]), 5e6, "the winner was paid only what this RFQ received");

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOwner.selector, operator));
        rfq.recoverStrayBalance();
        uint64 ownerBefore = _balance(owner);
        vm.prank(owner);
        euint64 recovered = rfq.recoverStrayBalance();
        assertEq(_balance(address(rfq)), 0);
        assertEq(_balance(owner), ownerBefore + 77e6);
        assertEq(decrypt(recovered, address(token), ownerKey), 77e6);
    }

    /// @dev A token that moves 0 on the forward (hostile upgrade, or a balance bug): the seller gets 0, the money
    ///      stays in the escrow (never more out than in), and the owner can recover it.
    function test_escrow_forwardMovingZero_staysRecoverable() public {
        token.setForwardHook(MockConfidentialToken.HookMode.MoveZero, address(rfq), address(0), "");
        uint256 id = _run(FP, _q2(5e6, 6e6));
        (, euint64 received,, euint64[] memory payouts) = _enc(id);
        assertEq(plaintextOf(received), 5e6, "Stipend paid the escrow");
        assertEq(plaintextOf(payouts[0]), 0, "the forward moved 0");
        assertEq(_balance(address(rfq)), 5e6);
        token.setForwardHook(MockConfidentialToken.HookMode.None, address(0), address(0), "");
        vm.prank(owner);
        rfq.recoverStrayBalance();
        assertEq(_balance(owner), FUND, "back to the owner");
    }

    /// @dev A forward that reverts reverts the whole settlement: no Stipend payment, invoice unused, RFQ still open.
    function test_escrow_forwardRevert_isAtomic() public {
        uint256 id = _openAs(operator, 2, FP, 0);
        _quote(id, 0, 5e6);
        _quote(id, 1, 6e6);
        token.setForwardHook(MockConfidentialToken.HookMode.Revert, address(rfq), address(0), "");
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(MockConfidentialToken.ForwardFailed.selector);
        rfq.settle(id);
        assertEq(uint8(_status(id)), uint8(StipendRFQ.Status.Open));
        assertEq(stipend.getAllowance(allowanceId).paymentsInPeriod, 0);
        assertFalse(stipend.isInvoiceUsed(allowanceId, address(rfq), rfq.invoiceIdOf(id)));
        assertEq(_balance(owner), FUND);
    }

    /// @dev A token calling back into the RFQ during a forward is refused. Two layers:
    ///      (1) the token itself is never the owner or the operator, so its call fails the role check;
    ///      (2) a call routed through a contract that IS the operator reaches the `nonReentrant` lock.
    function test_escrow_reentryFromTheTokenIsRefused() public {
        uint256 other = _openQuoted();
        uint256 id = _openQuoted();
        token.setForwardHook(
            MockConfidentialToken.HookMode.CallBack, address(rfq), address(rfq), abi.encodeCall(rfq.settle, (other))
        );
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        rfq.settle(id);
        assertFalse(token.hookCallSucceeded());
        assertEq(bytes4(token.hookCallReturn()), StipendRFQ.NotOwnerOrOperator.selector, "layer 1: role check");
        assertEq(uint8(_status(other)), uint8(StipendRFQ.Status.Open), "the other RFQ was not settled");
    }

    function test_escrow_reentryThroughTheOperatorHitsTheLock() public {
        ReenteringOperator op = new ReenteringOperator(rfq);
        vm.prank(owner);
        rfq.setOperator(address(op));
        operator = address(op); // the helpers prank as `operator`
        uint256 other = _openQuoted();
        uint256 id = _openQuoted();
        op.arm(other);
        token.setForwardHook(
            MockConfidentialToken.HookMode.CallBack, address(rfq), address(op), abi.encodeCall(op.reenter, ())
        );
        vm.warp(block.timestamp + 1 hours);
        vm.prank(address(op));
        rfq.settle(id);
        assertTrue(op.called(), "the callback ran");
        assertEq(bytes4(op.lastError()), StipendRFQ.Reentrancy.selector, "layer 2: nonReentrant");
        assertEq(uint8(_status(other)), uint8(StipendRFQ.Status.Open));
        // The lock is released afterwards: the other RFQ settles normally.
        token.setForwardHook(MockConfidentialToken.HookMode.None, address(0), address(0), "");
        vm.prank(address(op));
        rfq.settle(other);
        assertEq(uint8(_status(other)), uint8(StipendRFQ.Status.Settled));
    }

    function test_pricing_withdrawingSecondPriceAlsoStopsOpenOperatorRfqs() public {
        vm.prank(owner);
        rfq.setPolicy(2, true);
        uint256 id = _openAs(operator, 2, SP, 0);
        _quote(id, 0, 5e6);
        _quote(id, 1, 6e6);
        vm.prank(owner);
        rfq.setPolicy(2, false);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.PricingNotAllowed.selector, SP));
        rfq.settle(id);
        vm.prank(owner); // the owner may still settle it (or cancel it)
        rfq.settle(id);
        assertEq(_balance(s[0]), 6e6, "paid p2");
    }

    function test_orders_releaseOnlyAfterSettlement() public {
        bytes32 ref = keccak256("order-46");
        uint256 id = _openAs(operator, 2, FP, ref);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotSettled.selector, id));
        rfq.releaseOrder(ref, id); // an open RFQ is released by cancel, never by releaseOrder
        assertEq(rfq.rfqOfOrder(ref), id);
    }

    // =================================================================================================================
    // Round 2, R2-M03: releaseOrder(orderRef, expectedRfqId) is bound to the RFQ holding the reference
    // =================================================================================================================

    /// @dev Open, quote and settle an RFQ for `ref` under the current caps; returns its id.
    function _settledOrder(bytes32 ref) internal returns (uint256 id) {
        id = _openAs(operator, 2, FP, ref);
        _quote(id, 0, 5e6);
        _quote(id, 1, 6e6);
        _settle(id);
    }

    function test_R2M03_releaseRefusedOrderWithTheCorrectRfqId() public {
        _updateCaps(allowanceId, 1e6, 200e6); // every quote is over the per-payment cap: refused
        bytes32 ref = keccak256("r2-order-1");
        uint256 id = _settledOrder(ref);
        (, euint64 received,,) = _enc(id);
        assertEq(decrypt(received, address(token), ownerKey), 0, "the owner decrypted: refused");
        vm.expectEmit(address(rfq));
        emit StipendRFQ.OrderReleased(ref, id);
        vm.prank(owner);
        rfq.releaseOrder(ref, id);
        assertEq(rfq.rfqOfOrder(ref), 0);
        assertEq(uint8(_status(id)), uint8(StipendRFQ.Status.Settled), "the RFQ itself is unchanged");
    }

    function test_R2M03_wrongRfqIdIsStale() public {
        bytes32 ref = keccak256("r2-order-2");
        uint256 other = _settledOrder(keccak256("r2-other"));
        uint256 id = _settledOrder(ref);
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.StaleOrderRelease.selector, ref, id, other));
        rfq.releaseOrder(ref, other); // a settled RFQ, but of another order
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.StaleOrderRelease.selector, ref, id, 0));
        rfq.releaseOrder(ref, 0);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.StaleOrderRelease.selector, ref, id, id + 100));
        rfq.releaseOrder(ref, id + 100); // a nonexistent RFQ id
        vm.stopPrank();
        assertEq(rfq.rfqOfOrder(ref), id, "still held");
        assertEq(rfq.rfqOfOrder(keccak256("r2-other")), other, "the other order is untouched");
    }

    function test_R2M03_openOrderCannotBeReleased() public {
        bytes32 ref = keccak256("r2-order-3");
        uint256 id = _openAs(operator, 2, FP, ref);
        _quote(id, 0, 5e6);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotSettled.selector, id));
        rfq.releaseOrder(ref, id);
        assertEq(rfq.rfqOfOrder(ref), id);
    }

    function test_R2M03_cancelledOrderIsAlreadyFree() public {
        bytes32 ref = keccak256("r2-order-4");
        uint256 id = _openAs(operator, 2, FP, ref);
        vm.prank(operator);
        rfq.cancel(id);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.OrderNotHeld.selector, ref));
        rfq.releaseOrder(ref, id);
        // Re-quoted: the cancelled RFQ's id is now stale for that reference.
        uint256 again = _openAs(operator, 2, FP, ref);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.StaleOrderRelease.selector, ref, again, id));
        rfq.releaseOrder(ref, id);
    }

    function test_R2M03_nonexistentOrder() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.OrderNotHeld.selector, keccak256("r2-never")));
        rfq.releaseOrder(keccak256("r2-never"), 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.OrderNotHeld.selector, bytes32(0)));
        rfq.releaseOrder(bytes32(0), 0); // the "no key" value is never held
    }

    function test_R2M03_onlyTheOwnerReleases() public {
        bytes32 ref = keccak256("r2-order-5");
        uint256 id = _settledOrder(ref);
        address[4] memory notOwner = [operator, s[0], s[1], outsider];
        for (uint256 i = 0; i < notOwner.length; ++i) {
            vm.prank(notOwner[i]);
            vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOwner.selector, notOwner[i]));
            rfq.releaseOrder(ref, id);
        }
        assertEq(rfq.rfqOfOrder(ref), id);
    }

    function test_R2M03_doubleReleaseReverts() public {
        bytes32 ref = keccak256("r2-order-6");
        uint256 id = _settledOrder(ref);
        vm.startPrank(owner);
        rfq.releaseOrder(ref, id);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.OrderNotHeld.selector, ref));
        rfq.releaseOrder(ref, id);
        vm.stopPrank();
    }

    /// @dev The finding: release -> re-quote -> settle -> a stale release of the OLD RFQ must not free the new one.
    function test_R2M03_staleReleaseAfterRequoteAndSettle() public {
        _updateCaps(allowanceId, 1e6, 200e6);
        bytes32 ref = keccak256("r2-order-7");
        uint256 first = _settledOrder(ref); // refused
        vm.prank(owner);
        rfq.releaseOrder(ref, first);
        _updateCaps(allowanceId, 50e6, 200e6);
        uint256 second = _settledOrder(ref); // paid
        (, euint64 received,,) = _enc(second);
        assertEq(decrypt(received, address(token), ownerKey), 5e6, "the re-quote was paid");
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.StaleOrderRelease.selector, ref, second, first));
        rfq.releaseOrder(ref, first); // the stale (retried) release request
        assertEq(rfq.rfqOfOrder(ref), second, "the paid order stays held");
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.DuplicateOrder.selector, ref, second));
        rfq.openRfq(_sellers(2), uint48(block.timestamp + 1 hours), uint48(block.timestamp + 2 hours), FP, 0, ref);
    }

    function test_R2M03_releaseAfterReassignment_whileTheNewRfqIsOpen() public {
        _updateCaps(allowanceId, 1e6, 200e6);
        bytes32 ref = keccak256("r2-order-8");
        uint256 first = _settledOrder(ref);
        vm.prank(owner);
        rfq.releaseOrder(ref, first);
        uint256 second = _openAs(operator, 2, FP, ref);
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.StaleOrderRelease.selector, ref, second, first));
        rfq.releaseOrder(ref, first);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotSettled.selector, second));
        rfq.releaseOrder(ref, second);
        vm.stopPrank();
        assertEq(rfq.rfqOfOrder(ref), second);
        // The new holder settles (refused again); only a release naming IT frees the reference.
        _quote(second, 0, 5e6);
        _quote(second, 1, 6e6);
        _settle(second);
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.StaleOrderRelease.selector, ref, second, first));
        rfq.releaseOrder(ref, first);
        rfq.releaseOrder(ref, second);
        vm.stopPrank();
        assertEq(rfq.rfqOfOrder(ref), 0);
    }

    function test_R2M03_duplicateWhileHeld_andSameSpecForDistinctOrders() public {
        bytes32 ref = keccak256("r2-order-9");
        uint256 id = _openAs(operator, 2, FP, ref);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.DuplicateOrder.selector, ref, id));
        rfq.openRfq(
            _sellers(2),
            uint48(block.timestamp + 1 hours),
            uint48(block.timestamp + 2 hours),
            FP,
            keccak256("spec"),
            ref
        );
        // The same specHash (`_openAs` always uses keccak256("spec")) for two distinct legitimate orders and for two
        // keyless repeat purchases: all four open, and each distinct key is held by its own RFQ.
        uint256 a = _openAs(operator, 2, FP, keccak256("r2-order-9b"));
        _openAs(operator, 2, FP, bytes32(0));
        _openAs(operator, 2, FP, bytes32(0));
        assertEq(rfq.rfqOfOrder(ref), id);
        assertEq(rfq.rfqOfOrder(keccak256("r2-order-9b")), a);
        assertEq(rfq.rfqOfOrder(bytes32(0)), 0, "the no-key value is never held");
    }

    /// @dev Releases never touch settlement: each RFQ has its own invoice, settles once, pays once.
    function test_R2M03_invoiceUniqueness_noSameRfqDoublePayout() public {
        _updateCaps(allowanceId, 1e6, 200e6);
        bytes32 ref = keccak256("r2-order-10");
        uint256 first = _settledOrder(ref);
        vm.prank(owner);
        rfq.releaseOrder(ref, first);
        _updateCaps(allowanceId, 50e6, 200e6);
        uint256 second = _settledOrder(ref);
        assertTrue(rfq.invoiceIdOf(first) != rfq.invoiceIdOf(second), "one invoice per RFQ");
        assertTrue(stipend.isInvoiceUsed(allowanceId, address(rfq), rfq.invoiceIdOf(first)));
        assertTrue(stipend.isInvoiceUsed(allowanceId, address(rfq), rfq.invoiceIdOf(second)));
        assertEq(stipend.getAllowance(allowanceId).paymentsInPeriod, 2, "one Stipend payment per RFQ");
        uint64 s0 = _balance(s[0]);
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOpen.selector, first));
        rfq.settle(first);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOpen.selector, second));
        rfq.settle(second);
        vm.stopPrank();
        assertEq(_balance(s[0]), s0, "no second payout");
        assertEq(s0, 5e6, "paid exactly once, by the second RFQ");
        assertEq(_balance(address(rfq)), 0);
    }

    // =================================================================================================================
    // Round 2, R2-L02: the price floor and what a payout of 1 unit does (not) reveal
    // =================================================================================================================

    /// @dev Open as the owner (second price is allowed), quote, settle as the owner; returns the winner's payout
    ///      (decrypted by that seller, token context) and `received` (decrypted by the owner).
    function _floorCase(StipendRFQ.Pricing pricing, uint64[] memory q, uint256 winner)
        internal
        returns (uint64 payout, uint64 received)
    {
        uint256 id = _openAs(owner, q.length == 1 ? 2 : q.length, pricing, 0);
        for (uint256 i = 0; i < q.length; ++i) {
            _quote(id, i, q[i]);
        }
        vm.warp(block.timestamp + 1 hours);
        vm.prank(owner);
        rfq.settle(id);
        (, euint64 rcv, ebool[] memory w, euint64[] memory payouts) = _enc(id);
        assertTrue(decrypt(w[winner], address(rfq), ownerKey), "expected winner");
        payout = decrypt(payouts[winner], address(token), sk[winner]);
        received = decrypt(rcv, address(token), ownerKey);
        assertEq(payout, received, "supported token: the winner's payout equals received");
    }

    function test_R2L02_priceFloor_firstPrice_quotes0_1_andAbove() public {
        (uint64 p0,) = _floorCase(FP, _q2(0, 5e6), 0);
        (uint64 p1,) = _floorCase(FP, _q2(1, 5e6), 0);
        (uint64 p2,) = _floorCase(FP, _q2(2, 5e6), 0);
        (uint64 pBig,) = _floorCase(FP, _q3(7e6, 3e6, 9e6), 1);
        assertEq(p0, 1, "a winning quote of 0 is paid the floor");
        assertEq(p1, 1, "a winning quote of 1 is paid 1: same payout as a quote of 0");
        assertEq(p2, 2, "above the floor: the quote itself");
        assertEq(pBig, 3e6);
    }

    /// @dev In these floor cases, the first-priority seller wins with a quote of 0. A rival can quote either 0 or 1
    ///      with the same winner, payout and receipt.
    function test_R2L02_priceFloor_secondPrice_payoutOfOneHidesWhetherTheRivalQuoted0Or1() public {
        (uint64 rivalZero, uint64 rcvZero) = _floorCase(SP, _q2(0, 0), 0);
        (uint64 rivalOne, uint64 rcvOne) = _floorCase(SP, _q2(0, 1), 0);
        assertEq(rivalZero, 1);
        assertEq(rivalOne, 1);
        assertEq(rcvZero, rcvOne, "the owner's view is identical too");
        (uint64 rivalTwo,) = _floorCase(SP, _q2(0, 2), 0);
        assertEq(rivalTwo, 2, "above the floor, p2 is exact");
        (uint64 big,) = _floorCase(SP, _q2(4e6, 6e6), 0);
        assertEq(big, 6e6);
        // k = 3: p2 = 0 and p2 = 1 also collapse to 1; p2 > 1 is exact.
        (uint64 a,) = _floorCase(SP, _q3(0, 0, 9e6), 0);
        (uint64 b,) = _floorCase(SP, _q3(0, 1, 9e6), 0);
        (uint64 c,) = _floorCase(SP, _q3(0, 5e6, 9e6), 0);
        assertEq(a, 1);
        assertEq(b, 1);
        assertEq(c, 5e6);
    }

    function test_R3L02_priceFloor_secondPrice_winningQuoteOfOnePinsRunnerUp() public {
        (uint64 two,) = _floorCase(SP, _q2(1, 1), 0);
        (uint64 three,) = _floorCase(SP, _q3(5e6, 1, 1), 1);
        assertEq(two, 1, "the winner's own quote rules out a runner-up of 0");
        assertEq(three, 1, "the only later seller tied the winner at 1");
    }

    function test_R3L02_priceFloor_secondPrice_lastWinnerPinsRunnerUp() public {
        (uint64 tie,) = _floorCase(SP, _q2(0, 0), 0);
        (uint64 two,) = _floorCase(SP, _q2(1, 0), 1);
        (uint64 three,) = _floorCase(SP, _q3(1, 5e6, 0), 2);
        assertEq(tie, 1, "a zero tie pays the floor and goes to the earlier seller");
        assertEq(two, 1, "the last seller won, so its rival quoted strictly above 0");
        assertEq(three, 1, "the last seller won, so both rivals quoted strictly above 0");
    }

    function test_R3L02_priceFloor_secondPrice_singleQuoteUsesSoleQuote() public {
        vm.prank(owner);
        rfq.setPolicy(1, false);
        uint64[] memory q = new uint64[](1);
        (uint64 zero,) = _floorCase(SP, q, 0);
        q[0] = 1;
        (uint64 one,) = _floorCase(SP, q, 0);
        assertEq(zero, 1, "the sole quote of 0 is paid the floor");
        assertEq(one, 1, "the sole quote of 1 gives the same payout and receipt");
    }

    // =================================================================================================================
    // Round 2, R2-L03: winner, escrow funded and seller paid are three different facts
    // =================================================================================================================

    /// @dev With a token that does not behave as supported (it moves 0 on the forward), the owner sees a winner flag
    ///      and `received` > 0, yet the seller was NOT paid. Only the seller's own decrypted payout proves payment.
    function test_R2L03_ownerViewIsNotProofThatTheSellerWasPaid() public {
        token.setForwardHook(MockConfidentialToken.HookMode.MoveZero, address(rfq), address(0), "");
        uint256 id = _run(FP, _q2(5e6, 6e6));
        (, euint64 received, ebool[] memory w, euint64[] memory payouts) = _enc(id);
        assertTrue(decrypt(w[0], address(rfq), ownerKey), "1. auction winner");
        assertEq(decrypt(received, address(token), ownerKey), 5e6, "2. escrow funded");
        assertEq(decrypt(payouts[0], address(token), sk[0]), 0, "3. NOT paid: the seller must not deliver");
        assertEq(_balance(s[0]), 0);
        assertEq(_balance(address(rfq)), 5e6, "residue in escrow, recoverable by the owner only");
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOwner.selector, operator));
        rfq.recoverStrayBalance();
    }

    /// @dev A forward that REVERTS reverts the whole settlement (nothing funded, nothing paid, RFQ still open): the
    ///      three facts never split that way. Covered by test_escrow_forwardRevert_isAtomic; here the owner's view.
    function test_R2L03_revertingForward_noWinnerNoFundingNoPayment() public {
        uint256 id = _openAs(operator, 2, FP, 0);
        _quote(id, 0, 5e6);
        _quote(id, 1, 6e6);
        token.setForwardHook(MockConfidentialToken.HookMode.Revert, address(rfq), address(0), "");
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(MockConfidentialToken.ForwardFailed.selector);
        rfq.settle(id);
        (, euint64 received, ebool[] memory w,) = _enc(id);
        assertEq(euint64.unwrap(received), bytes32(0), "no receipt");
        assertEq(w.length, 0, "no winner flags");
        assertEq(uint8(_status(id)), uint8(StipendRFQ.Status.Open), "the RFQ stays open (cancel or settle later)");
    }

    function _openQuoted() internal returns (uint256 id) {
        id = _openAs(operator, 2, FP, 0);
        _quote(id, 0, 3e6);
        _quote(id, 1, 4e6);
    }
}

/// @dev An operator that is a contract and re-enters the RFQ when the token calls it back during a forward.
contract ReenteringOperator {
    StipendRFQ internal immutable rfq;
    uint256 internal target;
    bool public called;
    bytes public lastError;

    constructor(StipendRFQ rfq_) {
        rfq = rfq_;
    }

    function arm(uint256 target_) external {
        target = target_;
    }

    function reenter() external {
        called = true;
        try rfq.settle(target) {}
        catch (bytes memory err) {
            lastError = err;
        }
    }
}
