# What we learned about FHEVM

- **Handles are deterministic and public.** A result handle is a hash of the operation, its operands, the ACL address, the
  chain id, the previous block hash and the timestamp, not of the contract that computed it. Equal values computed the same
  way share one handle. That is why the owner console can show the same handle for "Spent this period" and "Spent in
  total": until the first period rollover both are the same sum of the same receipts.
- **Handle collisions share ACL entries.** In the [feasibility spike](fhevm-spike.md) our `add(spent, transferred)`
  produced exactly the token's `add(balance, transferred)` handle for a fresh merchant, so the merchant could decrypt our
  running total. Mitigation in `Stipend.sol`: each allowance's accumulators start from a per-allowance zero
  (`sub(periodCap, periodCap)`, which only holders of the cap can compute into existence), are written amount first, and
  any imported or returned handle Stipend already holds is refused (tests `test_collision_*`).
- **Check handles that other contracts return.** A hostile token could hand back one of `pay`'s transient intermediates as
  its "receipt" and have Stipend grant it to the agent (finding R1). Stipend now accepts a receipt only if the token holds
  it persistently, which an honest receipt always does.
- **Never branch on a ciphertext.** An over-cap payment moves an encrypted 0 instead of reverting; the merchant learns the
  outcome by decrypting its receipt. Accepted and refused payments use the same execution gas and the same HCU.
- **The decryption context matters.** Caps and spending are decrypted with Stipend as the contract; a payment's receipt
  with the token, because the token holds it and Stipend has only transient access during `pay`.
- **Key loading is the slow part.** Before the first encryption the SDK downloads the FHE public key and verifies it
  against Zama's `KMSGeneration` contract on Ethereum Sepolia; the app starts this on page load. Cross-origin isolation
  (COOP + COEP `credentialless`) lets the TFHE WebAssembly use threads: about 6 s per encryption instead of 10 s.
- **The ACL is checked before the relayer.** A user decryption the ACL does not allow is refused by the Zama SDK after it
  reads the on-chain ACL, before any request reaches the relayer. A refusal by the KMS itself was not exercised.
- **Chain 97 specifics.** `ZamaEthereumConfig` reverts there; inherit `ZamaBscConfig`. One `pay` costs about 1.67M HCU of
  the 20M per-transaction limit. Forge prices transactions at 1 wei on chain 97 unless gas prices are passed explicitly.
