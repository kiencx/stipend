# Hosted procurement on BSC Testnet · 21 December 2026

Claude bought one report from Meridian for **2.40 cUSDCMock**. All three team-operated demo sellers submitted encrypted quotes through the [hosted application](https://stipend-theta.vercel.app/procurement). The buyer fetched the signed report from Redis both before and after revoking allowance #16.

[Sanitized tool timeline, receipts and verification results](hosted-rfq-6.json) · [Source revision](https://github.com/kiencx/stipend/commit/f6f427cfa682a96f731ec8e050dd6efbbf7e5244)

## What ran

The owner created a single-attempt allowance with encrypted 5.00 cUSDCMock caps and a 20-minute expiry. The existing token operator approval was active before the test and remained unchanged. The owner enabled the tripwire and bound the allowance to [StipendRFQ](https://testnet.bscscan.com/address/0xD8505C19d13F09D05fa44D1b838557B9fc85898D).

Two headless Claude Opus 5.5 sessions used the same local MCP journal and operator on chain 97. Only Stipend RFQ tools were enabled. The first session opened order `hosted97-v4-20261221-a16` and requested three quotes. A separate check repeated the quote requests while bidding was open. Each provider returned HTTP 200 with `idempotentReplay: true`. The chain recorded exactly three quote events.

After the 150-second bidding window, the second session checked the order, settled once under first-price rules, requested delivery and inspected the receipt. Only Meridian delivered. The provider URLs are public, while POST requests require authorization. This run used test tokens and simulated research from team-operated services.

## Verified transactions

All nine receipts returned success. Each block number links to the corresponding transaction.

| Action | Block | Gas used |
|---|---:|---:|
| Create allowance #16 | [149704222](https://testnet.bscscan.com/tx/0x0fbe0b4f4de899bb95a09e25b8e96d555356cb1e0b89b92666b68c4bec7482a6) | 613,625 |
| Enable tripwire | [149704227](https://testnet.bscscan.com/tx/0x468adab60365f1a2602f7d342ae9f4f1cb7d47e7cddf64c965dba673c311f02f) | 171,390 |
| Bind allowance | [149704241](https://testnet.bscscan.com/tx/0xb3f2bb4625395163bb2542db8d1dc4eb28f034d312c839d8f38a69ee96e54f0e) | 43,927 |
| Open RFQ #6 | [149704284](https://testnet.bscscan.com/tx/0x0a59e9aa5b6fe335b9c09bd7a8062e23ed0f9e691ae9f16ba9fe918e412e150a) | 351,761 |
| Meridian quote | [149704354](https://testnet.bscscan.com/tx/0xfd24fab0fef19ab9c236790c36ecf305756aeb234032d85331c2b0ecc70716cf) | 359,262 |
| Keystone quote | [149704356](https://testnet.bscscan.com/tx/0x0cffec776ecdcdc43f9411a47f4c3e4f234ee183f7f5829896f8e92cc535fee7) | 361,655 |
| AlphaFlow quote | [149704364](https://testnet.bscscan.com/tx/0xf1a1bde09667cf69af99c07ccee43a24d9928e366a088f87858e0bea0dc833f8) | 356,783 |
| Settle | [149704640](https://testnet.bscscan.com/tx/0x8f903b9ef1c34ed6429873e23cd1237830d231af0ce1773256259641879fe827) | 2,382,528 |
| Revoke allowance #16 | [149704708](https://testnet.bscscan.com/tx/0xbb45aa923c22a5284d230b16af5128749a2cd43a1d760ab5cbf15f880146bca3) | 30,301 |

## What the receipts establish

The public events show participation and settlement. The amounts below come from authorized test-wallet decryptions. The owner verified 2,400,000 base units spent and received in escrow, Meridian as winner and an untripped tripwire. Meridian independently decrypted a payout of 2,400,000 base units.

The owner signed separate EIP-712 requests to `/api/procurement/delivery/retrieve`. Both returned HTTP 200 with one report, `service_delivered`, `kv_rest` and `provider_fhe_verified`. The buyer recomputed the same report hash and verified Meridian’s signature on both reads. The archive is configured for 30 days. This test checked immediate retrieval across requests. The delivery label records the hosted provider’s payout check, and the signature authenticates the seller. Neither establishes the accuracy of the report.
