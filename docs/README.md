# Documentation

| Document | What it covers |
|---|---|
| [`v4/ARCHITECTURE.md`](v4/ARCHITECTURE.md) | Sealed-bid procurement: contract lifecycle, ACL matrix, privacy limits. |
| [`v4/EVIDENCE-AND-BENCHMARKS.md`](v4/EVIDENCE-AND-BENCHMARKS.md) | Every live run with its transactions, costs and the test matrix. |
| [`v4/GUIDES.md`](v4/GUIDES.md) | Buyer, seller and operator guides. |
| [`allowances.md`](allowances.md) | The encrypted allowance on its own: the problem, the HTTP 402 flow, a walkthrough with a wallet, who can decrypt what, and its limits. |
| [`fhevm-lessons.md`](fhevm-lessons.md) | What building on FHEVM taught us: handles, collisions, ACL checks, costs. |
| [`architecture.md`](architecture.md) | Components, the HTTP 402 flow, off-chain trust, signed invoices, the finality rule, MCP guardrails, browser key handling, and why the browser contacts Ethereum Sepolia. |
| [`MAINNET.md`](MAINNET.md) | Cost per operation (gas, HCU), what the hosted demo needs to stay up, and what must change before mainnet. |
| [`threat-model.md`](threat-model.md) | Who can decrypt what, threats and limits (cap probing, operator power, token trust, predictable handles), and what this demo deployment exposes. |
| [`security-review.md`](security-review.md) | Findings of the internal security reviews, one row each: severity, fix and the test that pins it. |
| [`deployment.md`](deployment.md) | Contract addresses and deploy transactions, Sourcify status, the `forge verify-contract` commands for BscScan, the live smoke run on chain 97 (gas, HCU, decryptions, ACL) and the 1-wei deploy incident. |
| [`fhevm-spike.md`](fhevm-spike.md) | The feasibility spike before the contract was written: seven assumptions about the confidential token and FHEVM on chain 97, how each was checked, and the handle-collision finding. |
| [`sdk-e2e.md`](sdk-e2e.md) | `@stipend-protocol/sdk`: proof binding and reorg protection, the one-command testnet E2E run, the headless-browser check, latency. |
| [`web-app.md`](web-app.md) | The web app: screens, the merchant API and the signed-invoice decision, mobile layout, CSP and cross-origin isolation, the Playwright E2E run. |
| [`leak-lab-mcp.md`](leak-lab-mcp.md) | The Leak Lab (recorded run with every transaction), the MCP server and its live run, the EIP-6963 wallet picker, CI. |
| [`deploy-vercel.md`](deploy-vercel.md) | Deploying the web app on Vercel: settings, environment variables, rate limits, the post-deploy smoke checklist and its recorded results. |

`img/` holds the screenshots in `allowances.md`: crops of the full-page screenshots the Playwright runs write to `apps/web/screenshots/` (not committed).

Contract-level design decisions, the full ACL table and HCU costs are in [`contracts/README.md`](../contracts/README.md);
the MCP server's tools and configuration in [`packages/mcp/README.md`](../packages/mcp/README.md).

**File names.** Script and result names such as `scripts/g1-smoke.mjs`, `g2-e2e-live.json`, `g3-e2e-live.json`,
`g4-e2e-live.json` and the test file `g3-hardening.test.ts` carry the number of the build milestone that produced them:
1 contracts, 2 SDK, 3 web app, 4 Leak Lab and MCP server. Finding ids (R1, S1, …) are defined in
[`security-review.md`](security-review.md).
