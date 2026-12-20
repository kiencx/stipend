// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {FhevmHCUMeter} from "@fhevm/forge/IFhevm.sol";

import {StipendRFQTestBase} from "./StipendRFQTestBase.sol";

/// @notice Test-only ranking of k = 2..5 quotes, to project settle's HCU beyond the production limit of 3 sellers
///         (finding L-03). k = 2 and 3 repeat StipendRFQ._rank (plus the price floor) operation for operation;
///         k >= 4 is the straightforward generalization: one comparison per pair, one-hot flags from the pairs,
///         a min chain (first price), a running (lowest, second lowest) pair (second price).
contract RankBench is ZamaBscConfig {
    euint64[] internal q;

    function load(externalEuint64[] calldata h, bytes[] calldata proofs) external {
        delete q;
        for (uint256 i = 0; i < h.length; ++i) {
            euint64 v = FHE.fromExternal(h[i], proofs[i]);
            FHE.allowThis(v);
            q.push(v);
        }
    }

    function rank(bool second) external returns (ebool[] memory w, euint64 price) {
        uint256 k = q.length;
        w = new ebool[](k);
        if (k == 2) {
            ebool le01 = FHE.le(q[0], q[1]);
            w[0] = le01;
            w[1] = FHE.not(le01);
            price = second ? FHE.max(q[0], q[1]) : FHE.min(q[0], q[1]);
        } else if (k == 3) {
            ebool le01_ = FHE.le(q[0], q[1]);
            ebool le02 = FHE.le(q[0], q[2]);
            ebool le12 = FHE.le(q[1], q[2]);
            w[0] = FHE.and(le01_, le02);
            w[1] = FHE.and(FHE.not(le01_), le12);
            w[2] = FHE.not(FHE.or(le02, le12));
            euint64 lo01 = FHE.min(q[0], q[1]);
            price = second ? FHE.max(lo01, FHE.min(FHE.max(q[0], q[1]), q[2])) : FHE.min(lo01, q[2]);
        } else {
            // le[i][j] (i < j): q_i <= q_j. Seller i wins iff q_i <= q_j for every j > i and q_i < q_j for j < i.
            ebool[][] memory le = new ebool[][](k);
            for (uint256 i = 0; i < k; ++i) {
                le[i] = new ebool[](k);
                for (uint256 j = i + 1; j < k; ++j) {
                    le[i][j] = FHE.le(q[i], q[j]);
                }
            }
            for (uint256 i = 0; i < k; ++i) {
                ebool acc;
                bool started;
                for (uint256 j = 0; j < k; ++j) {
                    if (j == i) continue;
                    ebool term = j > i ? le[i][j] : FHE.not(le[j][i]);
                    acc = started ? FHE.and(acc, term) : term;
                    started = true;
                }
                w[i] = acc;
            }
            euint64 m1 = FHE.min(q[0], q[1]);
            euint64 m2 = FHE.max(q[0], q[1]);
            for (uint256 i = 2; i < k; ++i) {
                if (second) m2 = FHE.min(m2, FHE.max(m1, q[i]));
                m1 = FHE.min(m1, q[i]);
            }
            price = second ? m2 : m1;
        }
        price = FHE.max(price, uint64(1)); // the price floor, as in settle
    }
}

contract StipendRFQScalingTest is StipendRFQTestBase {
    RankBench internal bench;

    function setUp() public override {
        super.setUp();
        bench = new RankBench();
    }

    function _load(uint256 k) internal {
        externalEuint64[] memory h = new externalEuint64[](k);
        bytes[] memory proofs = new bytes[](k);
        for (uint256 i = 0; i < k; ++i) {
            (h[i], proofs[i]) = encryptUint64(uint64(10e6 + 7 * i), address(bench), address(this));
        }
        bench.load(h, proofs);
    }

    function _measure(uint256 k, bool second) internal returns (FhevmHCUMeter memory m) {
        _load(k);
        resetHCU();
        bench.rank(second);
        m = lastHCU();
        emit log(string.concat(
                "RANK|k=",
                vm.toString(k),
                second ? "|SP|" : "|FP|",
                vm.toString(m.transaction),
                "|",
                vm.toString(m.maxHandle)
            ));
    }

    /// @dev Prints the ranking cost per k and mode (`RANK|k|mode|HCU|depth`); asserts it grows with k.
    function test_scaling_rankingCost() public {
        for (uint256 mode = 0; mode < 2; ++mode) {
            uint256 prev;
            for (uint256 k = 2; k <= 5; ++k) {
                FhevmHCUMeter memory m = _measure(k, mode == 1);
                assertGt(m.transaction, prev, "the ranking cost grows with k");
                prev = m.transaction;
            }
        }
    }

    /// @dev The k >= 4 generalization picks the same winner and price as a cleartext reference (k = 4 and 5,
    ///      permutations, ties, zeros).
    function test_scaling_generalizationIsCorrect() public {
        _check4([uint64(30), 20, 20, 40]);
        _check4([uint64(5), 5, 5, 5]);
        _check4([uint64(9), 8, 7, 6]);
        _check4([uint64(0), 3, 0, 1]);
        _check5([uint64(30), 20, 20, 40, 25]);
        _check5([uint64(50), 40, 30, 20, 10]);
        _check5([uint64(7), 7, 3, 9, 3]);
        _check5([uint64(1), 2, 3, 4, 5]);
    }

    function _check4(uint64[4] memory v) internal {
        uint64[] memory d = new uint64[](4);
        for (uint256 i = 0; i < 4; ++i) {
            d[i] = v[i];
        }
        _check(d);
    }

    function _check5(uint64[5] memory v) internal {
        uint64[] memory d = new uint64[](5);
        for (uint256 i = 0; i < 5; ++i) {
            d[i] = v[i];
        }
        _check(d);
    }

    function _check(uint64[] memory v) internal {
        uint256 k = v.length;
        externalEuint64[] memory h = new externalEuint64[](k);
        bytes[] memory proofs = new bytes[](k);
        for (uint256 i = 0; i < k; ++i) {
            (h[i], proofs[i]) = encryptUint64(v[i], address(bench), address(this));
        }
        // Reference: winner = lowest quote, lowest index on ties; p1 = lowest, p2 = second lowest (with multiplicity).
        uint256 w;
        for (uint256 i = 1; i < k; ++i) {
            if (v[i] < v[w]) w = i;
        }
        uint64 p2 = type(uint64).max;
        for (uint256 i = 0; i < k; ++i) {
            if (i != w && v[i] < p2) p2 = v[i];
        }
        for (uint256 mode = 0; mode < 2; ++mode) {
            bench.load(h, proofs);
            (ebool[] memory flags, euint64 p) = bench.rank(mode == 1);
            uint64 expected = mode == 1 ? p2 : v[w];
            assertEq(plaintextOf(p), expected < 1 ? 1 : expected, "price (with the 1-unit floor)");
            for (uint256 i = 0; i < k; ++i) {
                assertEq(plaintextOf(flags[i]), i == w, "one-hot, ties to the lowest index");
            }
        }
    }
}
