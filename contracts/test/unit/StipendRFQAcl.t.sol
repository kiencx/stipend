// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ebool, euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {IACL} from "@fhevm/forge/interfaces/IACL.sol";

import {StipendRFQ} from "../../src/StipendRFQ.sol";
import {StipendRFQTestBase} from "./StipendRFQTestBase.sol";

/// @notice Hardening phase 2 (M-01, M-03, L-01): the ACL matrix of docs/qa/sealed-rfq-hardening/ACL-MATRIX.md,
///         checked handle by handle for every party, plus the inferences the docs list and quote-handle reuse.
///         User rows are checked by an actual user decryption (granted: the value comes back; refused: the KMS
///         verifier refuses for an ACL reason). Contract rows are checked with `persistAllowed`.
contract StipendRFQAclTest is StipendRFQTestBase {
    address internal removedViewer;
    uint256 internal removedViewerKey;

    uint256 internal rfqBefore; // settled while `removedViewer` was still a viewer
    uint256 internal rfqId; // settled after its removal: s0 loses (30), s1 wins (20), s2 silent; second price

    struct Party {
        string name;
        address who;
        uint256 key;
    }

    function setUp() public override {
        super.setUp();
        (removedViewer, removedViewerKey) = makeAddrAndKey("removed-viewer");
        allowanceId = _createFor(50e6, 200e6, 10, true); // tripwire on, so `armed` is in the matrix
        vm.startPrank(owner);
        stipend.addViewer(allowanceId, viewer);
        stipend.addViewer(allowanceId, removedViewer);
        vm.stopPrank();

        rfqBefore = _run(StipendRFQ.Pricing.SecondPrice, _q2(12e6, 11e6));
        vm.prank(owner);
        stipend.removeViewer(allowanceId, removedViewer);

        rfqId = _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 20e6, type(uint64).max));
    }

    // -- helpers ------------------------------------------------------------------------------------------------------

    function decryptBoolExternally(ebool h, address contractAddress, uint256 key) external returns (bool) {
        return decrypt(h, contractAddress, key);
    }

    function _parties() internal view returns (Party[8] memory p) {
        p[0] = Party("owner", owner, ownerKey);
        p[1] = Party("operator", operator, operatorKey);
        p[2] = Party("losing seller s0", s[0], sk[0]);
        p[3] = Party("winning seller s1", s[1], sk[1]);
        p[4] = Party("silent seller s2", s[2], sk[2]);
        p[5] = Party("viewer", viewer, viewerKey);
        p[6] = Party("removed viewer", removedViewer, removedViewerKey);
        p[7] = Party("outsider", outsider, outsiderKey);
    }

    /// @dev Strict: the USER is refused (every context used in this file holds its handle, asserted separately).
    function _isRefusal(bytes memory err) internal pure returns (bool) {
        return bytes4(err) == bytes4(keccak256("CleartextErrorUserNotAuthorizedForDecrypt(bytes32,address)"));
    }

    /// @dev `expected` is one bit per party, in `_parties()` order (bit 0 = owner).
    function _rowU(euint64 h, address ctx, uint8 expected, string memory what) internal {
        Party[8] memory p = _parties();
        for (uint256 i = 0; i < 8; ++i) {
            bool want = (expected >> i) & 1 == 1;
            string memory label = string.concat(what, " / ", p[i].name);
            assertEq(IACL(acl).persistAllowed(euint64.unwrap(h), p[i].who), want, string.concat("ACL: ", label));
            try this.decryptExternally(h, ctx, p[i].key) returns (uint64) {
                assertTrue(want, string.concat("decrypted but must not: ", label));
            } catch (bytes memory err) {
                assertFalse(want, string.concat("refused but must decrypt: ", label));
                assertTrue(_isRefusal(err), string.concat("refused for an ACL reason: ", label));
            }
        }
    }

    function _rowB(ebool h, address ctx, uint8 expected, string memory what) internal {
        Party[8] memory p = _parties();
        for (uint256 i = 0; i < 8; ++i) {
            bool want = (expected >> i) & 1 == 1;
            string memory label = string.concat(what, " / ", p[i].name);
            assertEq(IACL(acl).persistAllowed(ebool.unwrap(h), p[i].who), want, string.concat("ACL: ", label));
            try this.decryptBoolExternally(h, ctx, p[i].key) returns (bool) {
                assertTrue(want, string.concat("decrypted but must not: ", label));
            } catch (bytes memory err) {
                assertFalse(want, string.concat("refused but must decrypt: ", label));
                assertTrue(_isRefusal(err), string.concat("refused for an ACL reason: ", label));
            }
        }
    }

    /// @dev Contracts: RFQ, Stipend, token (persistent ACL only).
    function _contracts(bytes32 h, bool rfqC, bool stipendC, bool tokenC, string memory what) internal view {
        assertEq(IACL(acl).persistAllowed(h, address(rfq)), rfqC, string.concat(what, " / RFQ contract"));
        assertEq(IACL(acl).persistAllowed(h, address(stipend)), stipendC, string.concat(what, " / Stipend"));
        assertEq(IACL(acl).persistAllowed(h, address(token)), tokenC, string.concat(what, " / token"));
    }

    // bit masks, `_parties()` order
    uint8 internal constant OWNER = 1;
    uint8 internal constant OPERATOR = 2;
    uint8 internal constant S0 = 4;
    uint8 internal constant S1 = 8;
    uint8 internal constant S2 = 16;
    uint8 internal constant VIEWER = 32;
    uint8 internal constant REMOVED = 64;
    uint8 internal constant OUTSIDER = 128;

    // =================================================================================================================
    // The matrix
    // =================================================================================================================

    function test_matrix_quotes() public {
        (euint64[] memory q,,,) = _enc(rfqId);
        _rowU(q[0], address(rfq), S0, "quote of s0");
        _rowU(q[1], address(rfq), S1, "quote of s1");
        _contracts(euint64.unwrap(q[0]), true, false, false, "quote of s0");
        _contracts(euint64.unwrap(q[1]), true, false, false, "quote of s1");
        assertEq(euint64.unwrap(q[2]), bytes32(0), "silent seller: no quote handle");
    }

    function test_matrix_winnerFlags() public {
        (,, ebool[] memory w,) = _enc(rfqId);
        _rowB(w[0], address(rfq), OWNER, "winner flag of s0");
        _rowB(w[1], address(rfq), OWNER, "winner flag of s1");
        _contracts(ebool.unwrap(w[0]), true, false, false, "winner flag of s0");
        _contracts(ebool.unwrap(w[1]), true, false, false, "winner flag of s1");
        assertEq(ebool.unwrap(w[2]), bytes32(0), "silent seller: no flag");
        assertFalse(decrypt(w[0], address(rfq), ownerKey));
        assertTrue(decrypt(w[1], address(rfq), ownerKey));
    }

    /// @dev The escrow receipt: owner and CURRENT viewers; not the operator, not any seller (the winner learns the
    ///      same VALUE from its own payout handle), not a viewer removed before settlement.
    function test_matrix_escrowReceipt() public {
        (, euint64 received,,) = _enc(rfqId);
        _rowU(received, address(token), OWNER | VIEWER, "escrow receipt");
        _contracts(euint64.unwrap(received), true, false, true, "escrow receipt");
        assertEq(decrypt(received, address(token), ownerKey), 30e6);
        assertEq(decrypt(received, address(rfq), ownerKey), 30e6, "the RFQ contract is a valid context too");
    }

    /// @dev Viewer removal does not revoke: the removed viewer still decrypts the receipt of the RFQ settled while
    ///      it was a viewer.
    function test_matrix_removedViewerKeepsOldReceipts() public {
        (, euint64 old,,) = _enc(rfqBefore);
        _rowU(old, address(token), OWNER | VIEWER | REMOVED, "receipt settled before the removal");
        _contracts(euint64.unwrap(old), true, false, true, "receipt settled before the removal");
        assertEq(decrypt(old, address(token), removedViewerKey), 12e6);
    }

    /// @dev Token balances: the escrow's balance is held by the escrow and the token only (no user can decrypt it);
    ///      a seller's balance by that seller and the token.
    function test_matrix_tokenBalances() public {
        euint64 escrow = token.confidentialBalanceOf(address(rfq));
        _rowU(escrow, address(token), 0, "escrow balance");
        _contracts(euint64.unwrap(escrow), true, false, true, "escrow balance");
        euint64 winnerBal = token.confidentialBalanceOf(s[1]);
        _rowU(winnerBal, address(token), S1, "balance of s1");
        _contracts(euint64.unwrap(winnerBal), false, false, true, "balance of s1");
    }

    function test_matrix_payouts() public {
        (,,, euint64[] memory payouts) = _enc(rfqId);
        _rowU(payouts[0], address(token), S0, "payout of s0 (loser)");
        _rowU(payouts[1], address(token), S1, "payout of s1 (winner)");
        _contracts(euint64.unwrap(payouts[0]), true, false, true, "payout of s0");
        _contracts(euint64.unwrap(payouts[1]), true, false, true, "payout of s1");
        assertEq(euint64.unwrap(payouts[2]), bytes32(0), "silent seller: no payout handle");
        assertEq(decrypt(payouts[0], address(token), sk[0]), 0, "loser: encrypted zero");
        assertEq(decrypt(payouts[1], address(token), sk[1]), 30e6, "winner: p2");
    }

    /// @dev Stipend's encrypted allowance state. The removed viewer KEEPS the caps (unchanged since it was added:
    ///      removal does not revoke) but gets none of the handles created after its removal.
    function test_matrix_allowanceState() public {
        (euint64 perTx, euint64 periodCap, euint64 spent, euint64 lifetime) = stipend.getEncryptedState(allowanceId);
        (, ebool armed) = stipend.getTripwireState(allowanceId);
        _rowU(perTx, address(stipend), OWNER | VIEWER | REMOVED, "per-payment cap");
        _rowU(periodCap, address(stipend), OWNER | VIEWER | REMOVED, "period cap");
        _rowU(spent, address(stipend), OWNER | VIEWER, "spentInPeriod");
        _rowU(lifetime, address(stipend), OWNER | VIEWER, "lifetimeSpent");
        _rowB(armed, address(stipend), OWNER | VIEWER, "tripwire armed");
        bytes32[5] memory hs = [
            euint64.unwrap(perTx),
            euint64.unwrap(periodCap),
            euint64.unwrap(spent),
            euint64.unwrap(lifetime),
            ebool.unwrap(armed)
        ];
        for (uint256 i = 0; i < hs.length; ++i) {
            _contracts(hs[i], false, true, false, "allowance state");
        }
    }

    /// @dev Rotating the caps after removing a viewer cuts it off the new caps (the old ones stay readable).
    function test_matrix_capRotationCutsOffARemovedViewer() public {
        _updateCaps(allowanceId, 50e6, 200e6);
        (euint64 perTx, euint64 periodCap) = _caps(allowanceId);
        _assertRefused(perTx, address(stipend), removedViewerKey, "removed viewer on rotated cap");
        _assertRefused(periodCap, address(stipend), removedViewerKey, "removed viewer on rotated cap");
        _assertDecrypts(perTx, address(stipend), viewerKey, 50e6, "current viewer on rotated cap");
    }

    // =================================================================================================================
    // Inferences (M-01 items 1, 2, 3, 8)
    // =================================================================================================================

    /// @dev Item 2: with two quotes and second price, the paid winner learns the rival's EXACT quote, and who the rival
    ///      is (the only other seller that quoted, public).
    function test_inference_twoQuotesSecondPrice_winnerLearnsTheRivalQuote() public {
        (euint64[] memory q,,, euint64[] memory payouts) = _enc(rfqId);
        uint64 learnt = decrypt(payouts[1], address(token), sk[1]);
        assertEq(learnt, plaintextOf(q[0]), "payout == the loser's quote");
        (,,, uint8 count,,) = rfq.getRfq(rfqId);
        assertEq(count, 2, "public: exactly two quoted, so the rival is s0");
    }

    /// @dev Item 1: with one quote, everyone knows who won: the only seller with a payout handle (public), whose flag
    ///      is a trivial encryption of true.
    function test_inference_oneQuote_publicKnowsTheWinner() public {
        uint256 id1 = _run(StipendRFQ.Pricing.FirstPrice, _q3(type(uint64).max, 8e6, type(uint64).max));
        (,,, uint8 count,,) = rfq.getRfq(id1);
        (,,, euint64[] memory payouts) = _enc(id1);
        assertEq(count, 1);
        assertTrue(euint64.unwrap(payouts[1]) != bytes32(0) && euint64.unwrap(payouts[0]) == bytes32(0));
        assertEq(decrypt(payouts[1], address(token), sk[1]), 8e6);
    }

    /// @dev Items 3 and 8: a seller's payout of 0 has several causes it cannot tell apart, and the winner flag is set
    ///      even when nothing was paid. Each case: the winner (s1, lowest) sees 0 and the owner sees flag = true.
    function test_inference_zeroPayoutCauses_andWinnerFlagIsNotPayment() public {
        // a) cap refusal (per-payment cap 50 < every quote)
        uint256 a = _run(StipendRFQ.Pricing.FirstPrice, _q3(70e6, 60e6, 80e6)); // also trips the tripwire
        _assertWinnerUnpaid(a);
        // b) tripwire already locked: within the caps, still 0
        uint256 b = _run(StipendRFQ.Pricing.FirstPrice, _q3(30e6, 20e6, 25e6));
        _assertWinnerUnpaid(b);
        // c) insufficient owner balance (new period re-arms the tripwire; caps raised)
        vm.warp(block.timestamp + DAY);
        _updateCaps(allowanceId, type(uint64).max, type(uint64).max);
        uint256 c = _run(StipendRFQ.Pricing.FirstPrice, _q3(FUND + 3, FUND + 1, FUND + 2));
        _assertWinnerUnpaid(c);
        (, ebool armed) = stipend.getTripwireState(allowanceId);
        assertTrue(decrypt(armed, address(stipend), ownerKey), "not a cap refusal: the token moved 0 (balance)");
        // d) losing: a loser of a paid RFQ also sees 0
        (,,, euint64[] memory payouts) = _enc(rfqId);
        assertEq(decrypt(payouts[0], address(token), sk[0]), 0);
    }

    function _assertWinnerUnpaid(uint256 id) internal {
        (, euint64 received, ebool[] memory w, euint64[] memory payouts) = _enc(id);
        assertEq(decrypt(payouts[1], address(token), sk[1]), 0, "winner sees 0");
        assertTrue(decrypt(w[1], address(rfq), ownerKey), "flag still set");
        assertEq(decrypt(received, address(token), ownerKey), 0, "owner: nothing received");
    }

    // =================================================================================================================
    // L-01 and M-03
    // =================================================================================================================

    /// @dev L-01: before phase 3, with one quote the price handed to Stipend was the stored quote handle itself
    ///      (transient access for Stipend only). Since phase 3 the price is `max(price, MIN_PRICE)`, a fresh handle:
    ///      Stipend never touches the quote handle, and after settlement no one but its seller and the RFQ holds it.
    function test_L01_singleQuote_priceIsAFreshHandle() public {
        uint256 id1 = _open(3, StipendRFQ.Pricing.FirstPrice);
        _quote(id1, 1, 8e6);
        (euint64[] memory q,,,) = _enc(id1);
        vm.expectCall(
            address(stipend),
            abi.encodeCall(
                stipend.pay,
                (allowanceId, address(rfq), externalEuint64.wrap(euint64.unwrap(q[1])), "", rfq.invoiceIdOf(id1))
            ),
            0 // never with the quote handle
        );
        _settle(id1);
        _contracts(euint64.unwrap(q[1]), true, false, false, "single quote after settle");
        assertFalse(IACL(acl).persistAllowed(euint64.unwrap(q[1]), owner));
        assertFalse(IACL(acl).persistAllowed(euint64.unwrap(q[1]), operator));
        (,,, euint64[] memory payouts) = _enc(id1);
        assertEq(decrypt(payouts[1], address(token), sk[1]), 8e6, "still paid its quote");
    }

    /// @dev M-03: the proof binds (contract, seller) but not the RFQ. A seller re-submitting the same handle and
    ///      proof (here in a second RFQ, before the fix accepted and publicly linkable) is refused; a fresh
    ///      encryption of the SAME value is a new handle and is accepted, so updates keep working.
    function test_M03_quoteHandleCannotBeReused() public {
        uint256 a = _open(2, StipendRFQ.Pricing.FirstPrice);
        uint256 b = _open(2, StipendRFQ.Pricing.FirstPrice);
        (externalEuint64 h, bytes memory proof) = encryptUint64(5e6, address(rfq), s[0]);
        vm.prank(s[0]);
        rfq.submitQuote(a, h, proof);

        vm.prank(s[0]);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.QuoteHandleReused.selector, externalEuint64.unwrap(h)));
        rfq.submitQuote(b, h, proof);
        vm.prank(s[0]);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.QuoteHandleReused.selector, externalEuint64.unwrap(h)));
        rfq.submitQuote(a, h, proof); // same RFQ too

        (externalEuint64 h2, bytes memory proof2) = encryptUint64(5e6, address(rfq), s[0]); // same value, new handle
        assertTrue(externalEuint64.unwrap(h2) != externalEuint64.unwrap(h));
        vm.prank(s[0]);
        rfq.submitQuote(b, h2, proof2);
        (externalEuint64 h3, bytes memory proof3) = encryptUint64(4e6, address(rfq), s[0]); // an update in `a`
        vm.prank(s[0]);
        rfq.submitQuote(a, h3, proof3);
        (,,, uint8 countA,,) = rfq.getRfq(a);
        (,,, uint8 countB,,) = rfq.getRfq(b);
        assertEq(countA, 1, "a replacement does not change quoteCount");
        assertEq(countB, 1);
    }
}
