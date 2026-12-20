# Stipend RFQ round 3

**Ready for controlled live testnet validation.** No live validation, wallet signing, deployment or publication took place during this round. All changes are local on `spike/sealed-rfq` relative to `0519b8e`. The RFQ and Stipend contract sources are unchanged.

[Plan](00-IMPLEMENTATION-PLAN.md) · [Recovery](../sealed-rfq-hardening-round2/04-JOURNAL-RECOVERY.md) · [Permission checks](../sealed-rfq-hardening-round2/05-PERMISSION-LIFECYCLE.md) · [Live runbook](../sealed-rfq-hardening-round2/10-LIVE-VALIDATION-RUNBOOK.md)

## Evidence

| Finding | Result |
|---|---|
| R3-M01 | Rejected attempts keep their signed bytes and intent. The lagging receipt simulation consulted the mined nonce holder and stopped without a signature. A foreign transaction must be proven before advancing. A legacy rejection without bytes requires chain evidence. |
| R3-M02 | A mined revoke with unexplained active permission returned CLEANUP_INCOMPLETE even on recovery. The history must contain the known events. A verified later owner grant is left alone. |
| R3-M03 | The RPC timeout simulation checked history and sent zero revokes. The runner compares the owner's nonce at the uncached permission snapshot with latest and pending before a fresh token revoke. |
| R3-L01 | The CLI refuses invalid entries before RPC, including an invalid signed encoding with a matching byte hash. When the chain ID cannot be read, the runner leaves the journal unchanged. |
| R3-L02 | Three new Solidity unit tests cover the winner's own quote of one, last-priority winner and a sole submission among two invitations. See the [inference table](../sealed-rfq-hardening-round2/06-ACL-AND-PRIVACY.md). |

Astra 6.3 planned the fixes and a separate Astra 6.3 reviewer inspected the final diff. Sol 6.2 implemented the changes. Review identified missing snapshot evidence, stale head caching and incomplete journal identity checks. These were corrected and the re-review returned **No blocking issues found**.

## Local checks

| Command | Outcome |
|---|---|
| From scripts, `node --test test/{live-safety,permissions,run-journal}.test.mjs` | 100 passed |
| From scripts, `node --test test/rfq-live-cli.test.mjs` | 25 passed on local fake RPC, including cross-directory resume and incorrect path |
| From contracts, `FOUNDRY_PROFILE=unit forge test --offline` | 219 passed, 13 suites |
| From contracts, `forge fmt --check test/unit/StipendRFQEconomics.t.sol` | Passed |
| `pnpm -r --filter @stipend/sdk --filter @stipend/web --filter @stipend/mcp test` | SDK 137, web 78, MCP 23 passed |
| `pnpm typecheck`, `pnpm lint` | Passed for workspace packages providing these scripts |
| `node --check` on rfq-live.mjs and the three changed library modules, `git diff --check` | Passed |

Seven new cleanup scenarios initially failed against the baseline. The first single-quote fixture used only one invitation and was corrected to leave a second seller silent. Two additional CLI tests reproduced the chain-ID failure and malformed-journal issues before the final fixes. All passed on rerun.

## Manual QA

1. Review the chain 97 addresses and dry-run plan before any separately authorized live run. Use an isolated test wallet with no concurrent owner activity.
2. Confirm the absolute journal path works from both working directories. Never publish the journal or start a fresh run to recover an ambiguous transaction.
3. Confirm the four expected settlements, ACL verdicts and cleanup on chain. Inspect a pending or inconclusive revoke without replaying it. Preserve later owner grants.
4. Check the updated price-floor table against the demo narrative.

No fork or live RPC was used. This round adds no contract logic, so it makes no new gas or HCU measurement. A lagging or incomplete RPC can prevent automated recovery. History checks and nonce comparison cannot make separate on-chain transactions atomic.
