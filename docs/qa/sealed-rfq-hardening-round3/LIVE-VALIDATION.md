# Stipend RFQ · BSC Testnet 97

**PASS** · 20 December 2026 · 2026-12-20T06:50:44.945Z to 2026-12-20T06:55:40.582Z.

The working tree used the Round 3 runner over 0519b8e. Contract source was unchanged. The offline build, 219 Foundry unit tests and 125 runner tests passed before deployment. No mainnet assets were used.

[RFQ 0xd8505c19d13f09d05fa44d1b838557b9fc85898d](https://testnet.bscscan.com/address/0xd8505c19d13f09d05fa44d1b838557b9fc85898d) · [Deployment](https://testnet.bscscan.com/tx/0x8d178b879e67577d7536fac50b33c0005da8c24f8fe340931a2734432f3e3ef2) · [Test evidence](../../../scripts/results/rfq-live-2026-12-20T06-50-44-914Z.json)

## Settlement checks

| RFQ | Pricing | Outcome in cUSDCMock | Gas |
|---|---|---|---:|
| [A](https://testnet.bscscan.com/tx/0xab34965d8b381093c5ddc08eb3c5460cf60af78c5f6e41b9669939d6cc700c11) | second | Seller 1 received 2.75 | 2494112 |
| [D](https://testnet.bscscan.com/tx/0x6532b465dd3dc7a446902758ddaac171cac63c4416dd66421497cbf13cd3077a) | first | Seller 0 received 1.90 | 2382528 |
| [B](https://testnet.bscscan.com/tx/0x3dd98ba34df995f534905148f8c4be5c10ccba9aff9b1afb23cab87585c88c06) | second | Cap exceeded, zero paid | 2417909 |
| [C](https://testnet.bscscan.com/tx/0xf5bdf588f5672d959e7864341d6b2ade651e90636d252e3b7b5903fd0cc984e7) | second | Within cap, tripwire locked, zero paid | 2417909 |

All 29 distinct transaction receipts were re-read successfully. All four RFQs were settled with three quotes each, four used invoices, one Stipend payment event per RFQ and one forward per quoting seller. Zero-value transfers are included. Four payment slots were consumed. The period and lifetime totals were both 4.65, and the final tripwire was disarmed.

An extra decryption of the token balance handles at blocks 149532157 and 149532557 confirmed the net changes. Owner −4.65, seller 0 +1.90, seller 1 +2.75, seller 2 unchanged. All 43 expected values, 10 ACL checks and 6 expected decryption refusals passed. No failures or inconclusive results.

## Permissions and costs

[Allowance 12 was revoked](https://testnet.bscscan.com/tx/0xcaea81027fbcff6de706cda9ce75bb02f199ab664bc5566d632a043e6082ca3d) and independently read back as revoked. The pre-existing token operator remained active. The temporary token-operator grant and revoke path was therefore not exercised live. Two test sellers received 0.0015 tBNB each for gas. Total fees across all accounts were 0.0020523468 tBNB, excluding those transfers.

This evidence covers the four test scenarios. It does not verify off-chain delivery or production readiness. Keep the local journal and seller keys private. The linked result includes the test quotes and decrypted test values.
