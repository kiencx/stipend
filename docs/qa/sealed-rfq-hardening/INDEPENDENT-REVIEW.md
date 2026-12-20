# Sealed RFQ hardening: independent reviews

Every phase was reviewed by a **fresh** agent: a general-purpose Claude agent on the Opus model, never a Fable model,
and never the agent that wrote the code. Each reviewer got the diff range and the files, plus the requirements of
the findings. It did not get the author's conclusions. Each reviewer read the code, ran the tests it needed (unit
tests, node tests, read-only chain reads) and reported a verdict with findings. A re-review was asked of the same
reviewer after the fixes, so that it could check its own findings. The final review of the whole diff
`d832ec1..HEAD` used a new agent again.

No reviewer broadcast a transaction or read the secrets file.

| Phase | Scope (commits) | First verdict | Valid findings and fixes | Re-review |
|---|---|---|---|---|
| 1. H-01, H-02 | `89ef617` | PASS with Lows and Infos | L-1: quotes in an RFQ cut off by a rebind. L-2: the live script used the old `openRfq` signature. L-3: an out-of-range index in `isSellerAuthorized`. I-1, I-2: natspec. I-4: an allowlist without the escrow. All fixed in `5c3e435`. | PASS (the nits were folded into phase 2) |
| 2. M-01, M-03, L-01 | `a99fa53` | FAIL (documentation only) | Medium: the owner and viewer rows of "Who learns what" understated the leak; the paid price IS a quote. Lows: stale claims ("the price is fresh", "the operator gets no signal", k = 1 metadata), the transient-ACL re-grant, token balance rows, a strict refusal selector in the tests. Fixed in `b3e86b1`. | PASS (the invariant 7 wording was fixed afterwards) |
| 3. Economics, L-04 | `71ec209` | PASS with Lows | `releaseOrder` only after a settled RFQ (no double purchase). The second-price permission is also checked at settle. `PolicySet` is emitted at construction. The reentrancy test now reaches the lock through the operator. Documentation: the limits of `orderRef`, leftovers from a faulty token, liveness with silent sellers. Fixed in `48f475f`. | PASS with 2 documentation items (operator vs second-price settle; price-floor caveats), fixed in `6107983` |
| 4. M-02, M-04, L-02, hygiene | `6107983` | **FAIL** (1 Medium) | Medium: `sendSafely` could still land two transactions for one operation when a lost broadcast was mined and the next reads hit a lagging RPC backend (the reviewer's simulation gave `['ours-5', 'ours-6']`). Fixed in `e1cf48d`: a rebuild needs proof (no lost broadcast, or the transaction found on chain at that account and nonce is not ours). Lows: stuck resume, resume after cleanup, a superseded grant counted as ours, a stale `_deadline`, the second-price floor caveat, a false FAIL on a missing value. All fixed in `e1cf48d`. | PASS. Remaining Lows (a stranded cleanup, unwrapped resume reads, the nonce search on a non-archive RPC) fixed in `c77df65` |
| 5. L-03 | `6b45141` | **FAIL** (2 Medium) | Medium: the 4 and 5 seller depth projection left out the depth of each forward, which grows with k. Medium: the fork gas was said to be a lower bound of real gas, but the data contradicts it. Lows: the block-level explanation was wrong (the +32 is the first receipt of a fresh escrow), live gas ranges mixed two runs, the worst case left out the fresh escrow, rows did not check the outcome in their label, harness notes. Nits: model fit wording, k = 4 correctness. All fixed in the phase 5 review-fix commit. | see below |

The final review of the whole diff (phase 6) is recorded below once it completes.
