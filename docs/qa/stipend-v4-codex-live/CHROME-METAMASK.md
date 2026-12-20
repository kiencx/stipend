# Chrome and MetaMask acceptance run · 20 Dec 2026

Local production build on 127.0.0.1 port 32197. BSC Testnet 97 only. The test deployer supplied 0.004 tBNB total via a separate setup script. All subsequent writes below used the MetaMask extension. The reference RFQ and allowances 12 and 13 were left unchanged.

Buyer C deployed `0x6A75dc53055D7f1C849B537d81859911Fa16530f` with no separate AI operator. Allowance 14 used a synthetic 3.00 cUSDCMock cap per transaction and period, with the tripwire enabled. RFQ 1 used first-price, a quorum of two and a five-minute quote window ending at 15:21:16 UTC. The two sellers entered synthetic quotes of 1.90 and 2.40. The owner view showed two encrypted handles before the deadline. These test inputs are recorded deliberately and cannot be inferred from the event log alone.

| Step | BSC Testnet transaction hash |
| --- | --- |
| Faucet | 0x7ef28276bb9561fbc03b104e3f33e10799676b0fa4351428e7dd6f9c5a35dd48 |
| Deploy | 0x7baa4359cf8fd9e19b6d9f4cd7cfb98a190d1299236df8902f06c690f8750797 |
| Token authorization | 0x2f1156e59b1f442558ef9acf4bbf7b2b56670b9e4fba5ec2120bf7eb82b0af5c |
| Create | 0x4338a62e1c32a146093133578b88c139d7b39c756a9404576d5a6bd1328be31a |
| Tripwire | 0x8fc6304681f412a538a3a2548281465a2b3c10de8afff285853b929095aca87a |
| Bind | 0x166f584adbae233e4bb6b163abda8fa0da3fccb4e7b25ab768936030c52ddbcf |
| Approve both | 0x2fcdb751087a997d34d23f388670c3620d7da314897f6f1cc2a0b59c6d5e71bd |
| Open | 0xd166ea3a5354f7eaaef85fe4607edbfbb5c0294028f96aa6e277705eb7bc1d15 |
| Quote A | 0xcbc1800b24e6de7525d49dac67f3450f9fc198718d478eb295e0ff8234e37435 |
| Quote B | 0x21eb7693c91c16fb00b259142cae9270c192db6830842fb4321352c236143df9 |

## Recovery prompt regression

Chrome showed “Interrupted setup detected” during both normal tripwire and bind confirmations. The UI treated an intermediate saved checkpoint as an interruption. The banner and button label now share an idle-only display condition. Duplicate prevention and checkpoint persistence still use the original state. Independent review passed after aligning the label. Web Vitest 105/105, typecheck, targeted ESLint, production build and three zero-transaction Playwright remediation scenarios passed. The latter include reload recovery. Initial allowance creation took place before the UI fix.

## Settlement and delivery · PASS for this scenario

After rebuilding and reloading Chrome, the quote journal was intact. B and A separately decrypted 2.40 and 1.90 respectively. Changing accounts removed the prior decrypted display. Owner C settled after the deadline. Independent RPC readback returned status 2 (Settled), two quotes and a successful receipt with one Payment and one RfqSettled. Gas used was 1,856,129 at 0.12 gwei, or 0.00022273548 tBNB.

- [Settle](https://testnet.bscscan.com/tx/0xf598eee4e6def8248422560b98a3c7a05ed5c236ada652010a9352f7029d44d6)
- Owner decrypted A as winner and 1.90 received in escrow. B decrypted 0.00 and saw delivery unavailable. A decrypted 1.90 and signed FulfillDelivery. C signed RetrieveDelivery and opened the synthetic report. The delivery ID was `dlv_384280dcba0d1f3009344f54`. The title, supplier, settlement transaction and displayed report hash matched. Decrypting a second time in the buyer view showed “Matches owner-decrypted funded winner”.
- Signed report hash `0xc64c9a87f05dc6682762fba435a99d09bbf8152545592764153a829bdd529330`. Content was synthetic and served locally. This checks UI gating and authenticated delivery, without proving server-side knowledge of encrypted amounts.
- Owner Console showed one payment, caps 3.00 and 3.00, period and total spend 1.90, tripwire armed.
- [Revoke allowance 14](https://testnet.bscscan.com/tx/0x16a5b13647931a0b33bba6ef5cf29bf8bfc38a853f51a25d8fe6158138dfceb9) and [remove token operator](https://testnet.bscscan.com/tx/0xe6d89519f1263541ebed53779ab255af6c3867c4c6bd58d9d5641a8ba7007789). RPC confirmed revoked=true and isOperator(C, Stipend)=false. Test wallets retain leftover test tokens. Zama decryption requests showed 30 days, distinct from spending rights.

Scope was the owner-operated first-price flow. No second-price, over-cap or separate AI operator run in this Chrome session. Production was untouched.
