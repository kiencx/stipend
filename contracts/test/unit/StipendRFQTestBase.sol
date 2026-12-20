// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE} from "@fhevm/solidity/lib/FHE.sol";
import {FhevmHCUMeter} from "@fhevm/forge/IFhevm.sol";
import {ebool, euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {Stipend} from "../../src/Stipend.sol";
import {StipendRFQ} from "../../src/StipendRFQ.sol";
import {StipendTestBase} from "./StipendTestBase.sol";

/// @notice Shared setup and helpers of the StipendRFQ unit suites (in-memory cleartext FHEVM, token double, no RPC).
abstract contract StipendRFQTestBase is StipendTestBase {
    bytes4 internal constant INVALID_SIGNER = bytes4(keccak256("InvalidSigner(address)"));

    StipendRFQ internal rfq;
    uint256 internal allowanceId;

    address internal operator;
    uint256 internal operatorKey;
    address[3] internal s;
    uint256[3] internal sk;

    function setUp() public virtual override {
        super.setUp();
        (operator, operatorKey) = makeAddrAndKey("rfq-operator");
        (s[0], sk[0]) = makeAddrAndKey("seller0");
        (s[1], sk[1]) = makeAddrAndKey("seller1");
        (s[2], sk[2]) = makeAddrAndKey("seller2");

        vm.prank(owner);
        rfq = new StipendRFQ(stipend, operator);
        allowanceId = _createFor(50e6, 200e6, 10, false);

        address[] memory list = new address[](3);
        (list[0], list[1], list[2]) = (s[0], s[1], s[2]);
        vm.startPrank(owner);
        rfq.setSellers(list, true);
        // The spike-era suites (StipendRFQ, Authorization, Acl) cover both pricing modes and single quotes through
        // the operator, so they run under the PERMISSIVE owner policy. The defaults (quorum 2, operator first price
        // only) are tested in StipendRFQEconomics.t.sol, which resets them in its own setUp.
        rfq.setPolicy(1, true);
        vm.stopPrank();
    }

    // -- helpers ------------------------------------------------------------------------------------------------------

    function _createFor(uint64 perTx, uint64 period, uint16 maxPayments, bool tripwire) internal returns (uint256 id) {
        id = _createFull(owner, address(rfq), perTx, period, DAY, uint48(block.timestamp + 30 days), maxPayments);
        vm.startPrank(owner);
        if (tripwire) stipend.setTripwire(id, true);
        rfq.bindAllowance(id);
        vm.stopPrank();
    }

    function _sellers(uint256 n) internal view returns (address[] memory list) {
        list = new address[](n);
        for (uint256 i = 0; i < n; ++i) {
            list[i] = s[i];
        }
    }

    function _open(uint256 n, StipendRFQ.Pricing pricing) internal returns (uint256 rfqId) {
        vm.prank(operator);
        rfqId = _openRaw(rfq, _sellers(n), uint48(block.timestamp + 1 hours), pricing);
    }

    /// @dev The one place that knows `openRfq`'s signature. settleBy = deadline + 2 days (room for a period rollover), specHash fixed.
    function _openRaw(StipendRFQ target, address[] memory list, uint48 deadline, StipendRFQ.Pricing pricing)
        internal
        returns (uint256)
    {
        return target.openRfq(list, deadline, deadline + 2 days, pricing, keccak256("spec"), bytes32(0));
    }

    function _quote(uint256 rfqId, uint256 i, uint64 price) internal {
        (externalEuint64 h, bytes memory proof) = encryptUint64(price, address(rfq), s[i]);
        vm.prank(s[i]);
        rfq.submitQuote(rfqId, h, proof);
    }

    function _settle(uint256 rfqId) internal returns (euint64 received) {
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        received = rfq.settle(rfqId);
    }

    /// @dev Open, quote (a price of type(uint64).max means "no quote"), settle.
    function _run(StipendRFQ.Pricing pricing, uint64[] memory quotes) internal returns (uint256 rfqId) {
        rfqId = _open(quotes.length, pricing);
        for (uint256 i = 0; i < quotes.length; ++i) {
            if (quotes[i] != type(uint64).max) _quote(rfqId, i, quotes[i]);
        }
        _settle(rfqId);
    }

    function _q3(uint64 a, uint64 b, uint64 c) internal pure returns (uint64[] memory q) {
        q = new uint64[](3);
        (q[0], q[1], q[2]) = (a, b, c);
    }

    function _q2(uint64 a, uint64 b) internal pure returns (uint64[] memory q) {
        q = new uint64[](2);
        (q[0], q[1]) = (a, b);
    }

    function _enc(uint256 rfqId)
        internal
        view
        returns (euint64[] memory quotes, euint64 received, ebool[] memory isWinner, euint64[] memory payouts)
    {
        return rfq.getEncryptedRfq(rfqId);
    }

    /// @dev Each seller decrypts its own payout (token context); the owner decrypts the receipt, the winner flags and
    ///      Stipend's spending; the escrow ends where it started.
    function _assertOutcome(uint256 rfqId, int256 winner, uint64 paid, uint64 spentBefore) internal {
        _assertOutcome(rfqId, winner, paid, spentBefore, spentBefore);
    }

    function _assertOutcome(uint256 rfqId, int256 winner, uint64 paid, uint64 spentBefore, uint64 lifetimeBefore)
        internal
    {
        (euint64[] memory quotes, euint64 received, ebool[] memory isWinner, euint64[] memory payouts) = _enc(rfqId);
        (,,, uint8 quoteCount,,) = rfq.getRfq(rfqId);
        // Finding L-02: who quoted is read from the quote handles and cross-checked with quoteCount, so a seller
        // that quoted but got no payout (or no winner flag) fails here instead of being skipped as "did not quote".
        uint256 quoted;
        for (uint256 i = 0; i < payouts.length; ++i) {
            bool didQuote = euint64.unwrap(quotes[i]) != bytes32(0);
            if (!didQuote) {
                assertTrue(int256(i) != winner, "the winner quoted");
                assertEq(euint64.unwrap(payouts[i]), bytes32(0), "a silent seller has no payout");
                assertEq(ebool.unwrap(isWinner[i]), bytes32(0), "a silent seller has no winner flag");
                continue;
            }
            ++quoted;
            assertTrue(euint64.unwrap(payouts[i]) != bytes32(0), "every quoting seller has a payout handle");
            assertTrue(ebool.unwrap(isWinner[i]) != bytes32(0), "every quoting seller has a winner flag");
            uint64 expected = int256(i) == winner ? paid : 0;
            assertEq(decrypt(payouts[i], address(token), sk[i]), expected, "seller decrypts its payout");
            assertEq(decrypt(isWinner[i], address(rfq), ownerKey), int256(i) == winner, "owner decrypts winner flag");
        }
        assertEq(quoted, quoteCount, "quote handles match quoteCount");
        if (winner >= 0) assertLt(uint256(winner), payouts.length, "winner index in range");
        assertEq(decrypt(received, address(token), ownerKey), paid, "owner decrypts the escrow receipt");
        (,, euint64 spent, euint64 lifetime) = stipend.getEncryptedState(allowanceId);
        assertEq(decrypt(spent, address(stipend), ownerKey), spentBefore + paid, "owner: Stipend spentInPeriod");
        assertEq(decrypt(lifetime, address(stipend), ownerKey), lifetimeBefore + paid, "owner: Stipend lifetimeSpent");
        assertEq(_balance(address(rfq)), 0, "escrow keeps nothing");
    }
}

interface IACLLike {
    function persistAllowed(bytes32 handle, address account) external view returns (bool);
}
