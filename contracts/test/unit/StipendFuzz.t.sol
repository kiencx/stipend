// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ebool, euint64} from "encrypted-types/EncryptedTypes.sol";
import {IACL} from "@fhevm/forge/interfaces/IACL.sol";

import {StipendTestBase} from "./StipendTestBase.sol";
import {Stipend} from "../../src/Stipend.sol";

/// @notice Property tests. Values are read with `plaintextOf`, the cleartext the mock stack holds for each handle.
///
///         Invariants checked after every step of a random sequence (pay / warp / updateCaps / pause-unpause /
///         second merchant):
///         I1  a payment that moved funds left spentInPeriod <= the period cap in force at that payment;
///         I2  spentInPeriod <= the largest period cap in force at any time during the current period
///             (it can exceed the CURRENT cap only because the owner lowered it after spending);
///         I3  owner's loss == sum of transferred == sum of merchants' gains == lifetimeSpent;
///         I4  spentInPeriod == sum of transferred in the current period;
///         I5  each transferred is either 0 or exactly the requested amount, and is the requested amount iff
///             amount <= perTxCap, amount <= room and amount <= owner balance;
///         I6  the agent is never allowed (persistently or transiently) on either cap.
///         With the tripwire on (`testFuzz_randomSequenceTripwire`, which also re-arms it and turns it off and on at
///         random; turning it on re-arms it, and while it is off nothing locks), additionally:
///         I5' a payment moves its amount iff the tripwire is armed AND it is within the caps AND the balance; a
///             refusal by a cap (not by the balance) disarms it until the next period or a re-arm;
///         I7  the owner's decryption of the tripwire state matches the model, and the agent is never allowed on it.
contract StipendFuzzTest is StipendTestBase {
    /// forge-config: default.fuzz.runs = 256
    function testFuzz_singlePayment(uint64 perTx, uint64 period, uint64 amount, uint64 fund) public {
        fund = uint64(bound(fund, 0, FUND));
        // Keep most values in the range where every branch can win; the extremes are still reachable.
        if (perTx > 2 * FUND && perTx != type(uint64).max) perTx = uint64(bound(perTx, 0, 2 * FUND));
        if (period > 2 * FUND && period != type(uint64).max) period = uint64(bound(period, 0, 2 * FUND));
        if (amount > 2 * FUND && amount != type(uint64).max) amount = uint64(bound(amount, 0, 2 * FUND));
        // Bring the owner's balance down to `fund`.
        if (fund < FUND) {
            uint256 sinkId = _createFull(owner, makeAddr("drain"), FUND, FUND, DAY, uint48(block.timestamp + 1), 1);
            _payTo(sinkId, makeAddr("drain"), makeAddr("drainSink"), FUND - fund, bytes32("drain"));
        }
        assertEq(_balance(owner), fund);

        uint256 id = _create(perTx, period);
        euint64 t = _pay(id, amount);
        bool ok = amount <= perTx && amount <= period && amount <= fund;
        assertEq(plaintextOf(t), ok ? amount : 0, "I5");
        (euint64 spent, euint64 lifetime) = _spent(id);
        assertEq(plaintextOf(spent), ok ? amount : 0);
        assertEq(plaintextOf(lifetime), ok ? amount : 0);
        assertEq(_balance(owner), fund - (ok ? amount : 0));
    }

    // -- random sequences ---------------------------------------------------------------------------------------------

    struct Ghost {
        uint256 id;
        uint64 perTx;
        uint64 period;
        uint64 maxPeriodCapThisPeriod;
        uint64 spentThisPeriod; // model
        uint64 totalTransferred; // model
        uint64 ownerStart;
        uint48 periodStart;
        bool paused;
        bool tripwire;
        bool armed; // model
    }

    uint256 private _seed;

    function _rand(uint256 max) private returns (uint256) {
        _seed = uint256(keccak256(abi.encode(_seed)));
        return _seed % max;
    }

    function _amount() private returns (uint64) {
        // Mostly around the caps so both branches are exercised.
        uint256 r = _rand(4);
        if (r == 0) return uint64(_rand(10e6));
        if (r == 1) return uint64(_rand(80e6));
        if (r == 2) return uint64(_rand(300e6));
        return uint64(_rand(FUND + 1));
    }

    /// forge-config: default.fuzz.runs = 64
    function testFuzz_randomSequence(uint256 seed) public {
        _runSequence(seed, false);
    }

    /// forge-config: default.fuzz.runs = 64
    function testFuzz_randomSequenceTripwire(uint256 seed) public {
        _runSequence(seed, true);
    }

    function _runSequence(uint256 seed, bool tripwire) private {
        _seed = seed;
        Ghost memory g;
        g.perTx = uint64(_rand(100e6)) + 1;
        g.period = uint64(_rand(300e6)) + 1;
        g.maxPeriodCapThisPeriod = g.period;
        g.ownerStart = _balance(owner);
        g.id = _createFull(owner, agent, g.perTx, g.period, DAY, uint48(block.timestamp + 365 days), type(uint16).max);
        g.periodStart = uint48(block.timestamp);
        if (tripwire) {
            vm.prank(owner);
            stipend.setTripwire(g.id, true);
            g.tripwire = true;
            g.armed = true;
        }

        for (uint256 step = 0; step < 14; step++) {
            uint256 op = _rand(tripwire ? 12 : 10);
            if (op == 10) {
                // Re-arm (allowed while paused too: it only needs a non-revoked allowance), or turn it back on.
                vm.prank(owner);
                if (g.tripwire) stipend.rearmTripwire(g.id);
                else stipend.setTripwire(g.id, true);
                g.tripwire = true;
                g.armed = true;
            } else if (op == 11) {
                // Toggle. Turning it on re-arms it; while it is off nothing locks (the stale state is ignored).
                vm.prank(owner);
                stipend.setTripwire(g.id, !g.tripwire);
                g.tripwire = !g.tripwire;
                g.armed = true;
            } else if (op < 6) {
                _stepPay(g);
            } else if (op == 6) {
                vm.warp(block.timestamp + _rand(2 * DAY));
            } else if (op == 7) {
                g.perTx = uint64(_rand(100e6));
                g.period = uint64(_rand(300e6));
                _updateCaps(g.id, g.perTx, g.period);
                if (g.period > g.maxPeriodCapThisPeriod) g.maxPeriodCapThisPeriod = g.period;
            } else if (op == 8) {
                vm.prank(owner);
                if (g.paused) stipend.unpause(g.id);
                else stipend.pause(g.id);
                g.paused = !g.paused;
            } else {
                vm.warp(block.timestamp + DAY); // force a rollover on the next payment
            }
            _checkInvariants(g);
        }
    }

    function _stepPay(Ghost memory g) private {
        uint64 amount = _amount();
        address m = _rand(2) == 0 ? merchant : merchant2;
        if (g.paused) {
            (bool okCall,) = address(this).call(abi.encodeCall(this.payExternally, (g.id, m, amount)));
            assertFalse(okCall, "paused allowance must refuse");
            return;
        }
        // Model the rollover the contract will perform.
        if (block.timestamp >= g.periodStart + DAY) {
            uint256 elapsed = block.timestamp - g.periodStart;
            g.periodStart = uint48(g.periodStart + elapsed - (elapsed % DAY));
            g.spentThisPeriod = 0;
            g.maxPeriodCapThisPeriod = g.period;
            g.armed = true;
        }
        uint64 ownerBal = _balance(owner);
        uint64 room = g.period > g.spentThisPeriod ? g.period - g.spentThisPeriod : 0;
        bool withinCaps = amount <= g.perTx && amount <= room;
        bool ok = withinCaps && amount <= ownerBal;
        if (g.tripwire) {
            ok = ok && g.armed;
            g.armed = g.armed && withinCaps;
        }

        euint64 t = _payTo(g.id, agent, m, amount, _nextInvoice());
        uint64 moved = plaintextOf(t);
        assertEq(moved, ok ? amount : 0, "I5");
        g.spentThisPeriod += moved;
        g.totalTransferred += moved;
        assertEq(stipend.getAllowance(g.id).periodStart, g.periodStart, "period model");
        if (moved > 0) {
            (euint64 spent,) = _spent(g.id);
            assertLe(plaintextOf(spent), g.period, "I1");
        }
    }

    function payExternally(uint256 id, address m, uint64 amount) external {
        _payTo(id, agent, m, amount, _nextInvoice());
    }

    function _checkInvariants(Ghost memory g) private {
        (euint64 perTx, euint64 period, euint64 spent, euint64 lifetime) = stipend.getEncryptedState(g.id);
        uint64 spentClear = plaintextOf(spent);
        // While the stored period has elapsed, `spentInPeriod` still describes the previous period.
        if (!stipend.getAllowance(g.id).periodElapsed) {
            assertLe(spentClear, g.maxPeriodCapThisPeriod, "I2");
            assertEq(spentClear, g.spentThisPeriod, "I4");
        }
        uint64 ownerLoss = g.ownerStart - _balance(owner);
        assertEq(ownerLoss, g.totalTransferred, "I3 owner loss == sum transferred");
        assertEq(uint256(_balance(merchant)) + _balance(merchant2), g.totalTransferred, "I3 merchants gain");
        assertEq(plaintextOf(lifetime), g.totalTransferred, "I3 lifetime");
        assertFalse(IACL(acl).isAllowed(euint64.unwrap(perTx), agent), "I6 perTx");
        assertFalse(IACL(acl).isAllowed(euint64.unwrap(period), agent), "I6 period");
        (bool enabled, ebool armed) = stipend.getTripwireState(g.id);
        assertEq(enabled, g.tripwire, "I7 enabled");
        if (g.tripwire) {
            if (!stipend.getAllowance(g.id).periodElapsed) assertEq(plaintextOf(armed), g.armed, "I7 model");
        }
        if (ebool.unwrap(armed) != bytes32(0)) {
            assertFalse(IACL(acl).isAllowed(ebool.unwrap(armed), agent), "I7 agent");
        }
    }
}
