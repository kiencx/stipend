import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { ArchitectureDiagram } from "@/components/architecture";
import { ContractList, PAY_SNIPPET, WhoDecryptsTable } from "@/components/content";
import { AddressLink, Eyebrow, ExternalLink } from "@/components/ui";
import { ADDRESSES, KEY_BUCKET_URL, RELAYER_URL, RPC_FALLBACK_URLS, RPC_URL, SEPOLIA_RPC_URL } from "@/lib/config";

export const metadata: Metadata = { title: "Docs" };

const TOC = [
  ["model", "Confidentiality model"],
  ["who", "Who can decrypt what"],
  ["threat-model", "Threat model and limits"],
  ["architecture", "Architecture and the 402 flow"],
  ["integrate", "Integrate the SDK"],
  ["mcp", "Use it from an AI agent (MCP)"],
  ["v4-procurement", "V4: Confidential AI Procurement"],
  ["leak-lab", "How the Leak Lab works"],
  ["merchant-storage", "Merchant invoices without a database"],
  ["addresses", "Contracts and endpoints"],
  ["local", "Run it locally"],
  ["readiness", "Costs and mainnet readiness"],
] as const;

function H2({ id, children }: { id: string; children: ReactNode }) {
  return (
    <h2 id={id} className="border-t border-line pt-10 font-display text-3xl font-medium tracking-tight first:border-0 first:pt-0">
      {children}
    </h2>
  );
}

function Code({ children, label }: { children: string; label?: string }) {
  return (
    <figure className="mt-4">
      {label && <figcaption className="mb-1 font-mono text-[11px] uppercase tracking-[0.14em] text-muted">{label}</figcaption>}
      <pre className="overflow-x-auto rounded-xl bg-night p-4 font-mono text-[12.5px] leading-relaxed text-night-text">{children}</pre>
    </figure>
  );
}

const P = ({ children }: { children: ReactNode }) => <p className="mt-4 text-[15px] leading-relaxed text-ink-2">{children}</p>;
const C = ({ children }: { children: ReactNode }) => <code className="rounded bg-paper-2 px-1 py-0.5 font-mono text-[13px]">{children}</code>;

const THREATS: [string, string][] = [
  ["Public metadata", "Owner, agent and merchant addresses, timing, the number of payments, invoice ids and which allowance paid which merchant are public. Out of scope: Stipend hides amounts and limits, not the payment graph."],
  ["Public list prices", "A gate that quotes the same price to everyone makes that price public, and with it the amount of each payment. Private per-requester quotes need one invoice per requester (createInvoice(price))."],
  ["Cap probing", "Neither the agent nor a merchant can decrypt the caps, but both can infer them by paying: each receipt is the amount or 0. A binary search needs about log2(range) attempts (an internal security review recovered an exact cap in 27 payments over 3 periods). maxPaymentsPerPeriod bounds the rate, not the total; every successful probe moves real funds, and a merchant's successes cost it a delivery. Keep the allowlist on and the count low, watch spending, pause or revoke. Tripwire (setTripwire, off by default): the first payment in a period that a cap refuses sets an encrypted flag that makes every later payment of the period move 0; nothing public tells a locked period from a refusal, so a prober gets one useful refusal per period. In the Probe Lab scenario (10 payments per period), a prober that does not know ends on a wrong answer and a binary search takes 11 periods instead of 3, but a prober that pays rising amounts and stops at its first 0 needs 8: about log_(rate+1)(range) periods. A speed bump, strongest with a low maxPaymentsPerPeriod and the allowlist on; it does not prevent inference. The owner and viewers can decrypt the flag as an alarm; the agent never can. Whether the tripwire is on is public, so an agent that knows it is on knows after its first 0 that the period is locked; whether and when it tripped is hidden from merchants and everyone else. Cost: an honest over-cap payment also locks the period, and rearmTripwire is public."],
  ["Agent key compromise", "Loss is bounded by the per-payment cap, the period budget and maxPaymentsPerPeriod until the owner pauses or revokes."],
  ["Operator power", "On this legacy ERC-7984 token an operator can move ANY amount until its expiry, and Stipend is that operator: a bug in Stipend is a bug with the owner's whole balance. Mitigations: a small non-upgradeable contract with tests, a short expiry, a dedicated spending wallet. Revoking an allowance does not remove the operator (other allowances need it); remove it explicitly with setOperator(stipend, 0)."],
  ["Owner balance short", "The token moves 0, the merchant decrypts 0 and does not deliver, and the owner sees it when decrypting spending."],
  ["Reorgs", "The merchant delivers only when the payment block is at or below the RPC's finalized block AND has at least 3 confirmations (15 when the RPC has no finalized tag), then re-reads the receipt and requires the same canonical block."],
  ["Viewer removal", "Removing a viewer stops sharing new values only. ACL grants cannot be withdrawn: a removed viewer keeps every handle it was given."],
  ["Token trust", "cUSDCMock is an upgradeable proxy whose owner can upgrade, pause, denylist and add observers with decryption rights over the token's handles (balances, receipts; not Stipend's caps or spending). Today there are none. Stipend's own guarantee is narrower and holds against a hostile token: it cannot make Stipend grant Stipend's handles to anyone. A denylisted Stipend would make every pay() revert (a denial of service; funds are not at risk)."],
  ["Predictable handles", "A handle is a hash of the operation, its operands and the block; equal handles mean equal values. Stipend seeds each allowance's accumulators so they never collide with another account's handles, and refuses imported or returned handles it already holds."],
  ["HCU allowlist", "Chain 97's HCU limit contract has an allowlist that is currently off. If Zama turns it on, every FHE operation from a contract that is not admitted reverts, including all of Stipend."],
  ["Zama infrastructure", "Coprocessors, the KMS and the relayer are trusted for confidentiality and for correct decryption."],
  ["Fixed per allowance", "agent, expiry, period length and maxPaymentsPerPeriod cannot change after creation; caps, allowlist, pause and viewers can."],
  ["This demo", "The demo agent's key sits in the tab's sessionStorage (demo only). The demo merchant's ledger is public: anyone can see the amount and the paid/refused outcome of every payment to the demo merchant, including yours, by allowance id, which narrows your caps (with two known prices, a refused 8.00 tells that a cap is below 8). And anyone holding a payment proof can re-fetch the same purchase until 10 minutes after the invoice expired (see invoices below)."],
];

export default function DocsPage() {
  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
      <Eyebrow>Documentation</Eyebrow>
      <h1 className="mt-2 font-display text-4xl font-medium tracking-tight">How Stipend keeps an agent&apos;s budget secret, and where it does not.</h1>
      <div className="mt-10 grid gap-10 lg:grid-cols-[220px_1fr]">
        <nav aria-label="On this page" className="lg:sticky lg:top-24 lg:self-start">
          <ol className="space-y-1.5 text-[14px]">
            {TOC.map(([id, label]) => (
              <li key={id}>
                <a href={`#${id}`} className="text-ink-2 underline-offset-4 hover:text-ink hover:underline">
                  {label}
                </a>
              </li>
            ))}
          </ol>
        </nav>

        <article className="min-w-0 space-y-6">
          <section>
            <H2 id="model">Confidentiality model</H2>
            <P>
              An allowance has public fields (owner, agent, period length, expiry, payment counter, pause/revoke, allowlist, viewers) and four
              encrypted ones: the per-payment cap, the budget per period, the amount spent in the period and the lifetime total. All four are{" "}
              <C>euint64</C> ciphertexts handled by the Zama coprocessors; the contract only ever holds handles.
            </P>
            <P>
              On <C>pay()</C> the agent sends its price encrypted under an input proof bound to Stipend and to the agent&apos;s address. The
              contract computes, on ciphertexts, whether the amount fits both caps and selects either the amount or 0. It never branches or
              reverts on an encrypted value, so an accepted and a refused payment cost the same execution gas and the same HCU and look identical on chain. What moved is
              recorded as <C>transferred</C>, and spending grows by what actually moved, not by what was asked.
            </P>
            <Code label="Stipend.pay(), simplified">{PAY_SNIPPET}</Code>
            <P>Decryption is a user decryption through Zama&apos;s relayer and KMS. It needs both the user and the decryption context (a contract) on the handle&apos;s ACL:</P>
            <div className="mt-4 overflow-x-auto rounded-xl border border-line bg-card">
              <table className="w-full min-w-[560px] text-left text-[13px]">
                <thead className="bg-paper-2/60 text-ink-2">
                  <tr>
                    <th className="px-4 py-2 font-medium">Handle</th>
                    <th className="px-4 py-2 font-medium">Decrypt with contract</th>
                    <th className="px-4 py-2 font-medium">Why</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-t border-line">
                    <td className="px-4 py-2">caps, spent in period, lifetime spent</td>
                    <td className="px-4 py-2">Stipend</td>
                    <td className="px-4 py-2">Stipend holds them persistently.</td>
                  </tr>
                  <tr className="border-t border-line">
                    <td className="px-4 py-2">a payment&apos;s transferred amount</td>
                    <td className="px-4 py-2">the token (cUSDCMock)</td>
                    <td className="px-4 py-2">The token holds receipts; Stipend only has transient access during pay().</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <H2 id="who">Who can decrypt what</H2>
            <div className="mt-5">
              <WhoDecryptsTable />
            </div>
            <P>
              The headline property is the first row: <strong>the agent cannot decrypt its caps</strong>, so a prompt-injected agent cannot read
              them out. Spending is a weaker claim: the agent has no ACL access to the totals, but it knows every amount it paid and can decrypt
              every receipt, so it can add them up.
            </P>
            <P>
              Viewers: <C>addViewer</C> grants the current caps and totals, and every value created later is granted to the viewers listed at
              that moment. Receipts of payments made before a viewer was added are not shared (Stipend keeps no persistent access to them). Up
              to three viewers; the agent, the owner, Stipend and the token cannot be viewers. A viewer that connects at <C>/app</C> finds
              these allowances under &quot;Shared with me&quot;, read-only, and decrypts them with its own signature.
            </P>
          </section>

          <section>
            <H2 id="threat-model">Threat model and limits</H2>
            <dl className="mt-5 divide-y divide-line rounded-xl border border-line bg-card">
              {THREATS.map(([k, v]) => (
                <div key={k} className="grid gap-1 px-4 py-3 sm:grid-cols-[180px_1fr] sm:gap-4">
                  <dt className="text-[14px] font-semibold text-ink">{k}</dt>
                  <dd className="text-[14px] leading-relaxed text-ink-2">{v}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section>
            <H2 id="architecture">Architecture and the 402 flow</H2>
            <div className="mt-5">
              <ArchitectureDiagram />
            </div>
            <ol className="mt-6 list-decimal space-y-2 pl-5 text-[15px] leading-relaxed text-ink-2">
              <li>
                The agent requests <C>GET /api/merchant/quote</C> (with <C>X-Stipend-Allowance</C>).
              </li>
              <li>
                The merchant answers <C>402</C> with an invoice: chain, Stipend, token, <C>payTo</C>, price, expiry, and a 32-byte{" "}
                <C>secret</C>. Only <C>invoiceId = keccak256(secret)</C> will ever go on chain.
              </li>
              <li>
                The agent checks the invoice (its chain, contract, token, <C>expectedPayTo</C>, its own max price), encrypts the price and calls{" "}
                <C>Stipend.pay(id, payTo, encAmount, proof, invoiceId)</C>.
              </li>
              <li>
                It retries the request with <C>X-PAYMENT: {"{ txHash, invoiceId, secret }"}</C>. Without the right secret the merchant answers a
                fresh 402 and reveals nothing.
              </li>
              <li>
                The merchant checks the <C>Payment</C> event (contract, payTo, invoice, allowance), waits for finality, re-reads the receipt,
                decrypts <C>transferred</C> with its own key and compares it with the price.
              </li>
              <li>
                Enough: <C>200</C> and the goods. Zero or less: a new <C>402</C>. This is x402-shaped; it is not compatible with x402 or Binance
                B402, which settle public ERC-20 transfers.
              </li>
            </ol>
          </section>

          <section>
            <H2 id="integrate">Integrate the SDK</H2>
            <P>
              <C>@stipend-protocol/sdk</C> wraps the contracts and the 402 loop for each role. FHE clients come from <C>@stipend-protocol/sdk/web</C> (browser) or{" "}
              <C>@stipend-protocol/sdk/node</C> (servers, agents). Amounts are token base units (6 decimals).
            </P>
            <Code label="Owner (browser)">{`import { createStipendOwner, toBaseUnits } from "@stipend-protocol/sdk";
import { createWebFhe } from "@stipend-protocol/sdk/web";

const fhe = createWebFhe({ publicClient, walletClient });    // bound to the owner's account
void fhe.warmUp();                                            // on page load: FHE key + WASM
const owner = createStipendOwner({ publicClient, walletClient, fhe });

await owner.getTestFunds();                                   // testnet faucet, once per 24 h
await owner.authorize({ durationSeconds: 3 * 86400 });        // token.setOperator(stipend, until)
const { id } = await owner.createAllowance({
  agent, perTxCap: toBaseUnits("5"), periodCap: toBaseUnits("12"),
  periodSeconds: 86400, expiresAt: now + 2 * 86400, maxPaymentsPerPeriod: 10,
});
await owner.setTripwire(id, true);                            // optional: lock a period after its first refusal
const { perTxCap, spentInPeriod, tripwire } = await owner.decryptAllowance(id); // owner and viewers only
if (tripwire?.tripped) await owner.pause(id);                 // a refusal you did not expect: someone may be probing`}</Code>
            <Code label="Agent (Node)">{`import { createStipendAgent, toBaseUnits } from "@stipend-protocol/sdk";
import { createNodeFhe } from "@stipend-protocol/sdk/node";

const agent = createStipendAgent({
  publicClient, walletClient, fhe: createNodeFhe({ publicClient, walletClient }),
  allowanceId: 7n,
  maxPrice: toBaseUnits("10"),         // client-side guard, checked before anything is encrypted
  expectedPayTo: "0xMerchant…",        // refuse invoices relayed for another merchant
});
const res = await agent.fetchWithPay("https://merchant.example/api/quote");
// 402 -> check invoice -> encrypt price -> Stipend.pay -> retry with X-PAYMENT -> 200`}</Code>
            <Code label="Merchant (Next.js route handler)">{`import { createStipendMerchant, toBaseUnits } from "@stipend-protocol/sdk";
import { createNodeFhe } from "@stipend-protocol/sdk/node";

const merchant = createStipendMerchant({
  publicClient,
  fhe: createNodeFhe({ publicClient, walletClient }),           // merchant key: server only
  signedInvoices: { key: process.env.MERCHANT_INVOICE_KEY },    // stateless: safe on serverless
});
const gate = merchant.requirePayment({ price: toBaseUnits("1.5"), resource: "/api/quote" });

export async function GET(request: Request) {
  return gate.handle(request, (payment) => Response.json({ quote: "…", tx: payment.txHash }));
}`}</Code>
            <P>
              Use the gate (<C>gate.handle</C>, <C>gate.node</C>) or <C>verifyProof</C>. The lower-level <C>verifyPayment(txHash, invoiceId)</C>{" "}
              trusts its caller, because a payment&apos;s transaction hash and invoice id are public as soon as it is broadcast.
            </P>
          </section>

          <section>
            <H2 id="mcp">Use it from an AI agent (MCP)</H2>
            <P>
              <C>@stipend-protocol/mcp</C> is a stdio MCP server with three tools: <C>stipend_fetch(url)</C> (request a URL; on 402 pay the invoice from
              the allowance and retry), <C>stipend_pay(invoice)</C> and <C>stipend_status()</C>. It is configured by environment: the agent key,
              the allowance id, a hard maximum price (a tool call can only lower it) and the merchants it may pay (required), optionally the
              origins it may call. Tool results never contain the key or an invoice secret.
            </P>
            <Code label="Claude Code">{`claude mcp add stipend \
  --env STIPEND_AGENT_PRIVATE_KEY=0x... \
  --env STIPEND_ALLOWANCE_ID=1 \
  --env STIPEND_MAX_PRICE=2.00 \
  --env STIPEND_EXPECTED_PAY_TO=<merchant payTo> \
  -- node packages/mcp/dist/index.js`}</Code>
            <P>
              The package README has the Claude Desktop configuration and the guardrails in detail. The caps stay encrypted: the server reports
              the allowance&apos;s public state, never the caps, because the agent cannot decrypt them.
            </P>
          </section>

          <section>
            <H2 id="v4-procurement">V4: Confidential AI Procurement</H2>
            <P>
              <Link href="/procurement" className="underline">Stipend V4</Link> adds sealed-bid multi-supplier procurement on top of the
              unchanged Stipend V3 contract via <C>StipendRFQ.sol</C> (owner-bound, non-upgradeable, 2–3 approved sellers per RFQ). An AI
              operator opens an RFQ, collects locally encrypted quotes from competing suppliers, settles the auction inside FHE, and triggers
              service delivery once the winning seller independently verifies a positive decrypted payout.
            </P>
            <ul className="mt-4 list-disc space-y-2 pl-5 text-[15px] leading-relaxed text-ink-2">
              <li>
                <strong>Encrypted winner selection &amp; pricing:</strong> <C>settle()</C> compares raw encrypted quotes pairwise with{" "}
                <C>FHE.le</C> (earliest-index tie-breaking), applies a single <C>MIN_PRICE = 1</C> base-unit floor after ranking, defaults to{" "}
                <strong>first-price</strong> (second-price requires explicit owner opt-in via <C>operatorMaySecondPrice</C>), pays into{" "}
                <C>StipendRFQ</C> escrow through <C>Stipend.pay()</C> under the encrypted caps and tripwire, and executes one confidential
                transfer per quoting seller (winning slot receives <C>received</C>; losing slots receive encrypted <C>0</C>).
              </li>
              <li>
                <strong>Three Zama ACL contexts:</strong> (1) <C>Stipend</C> holds caps, spending, and tripwire (owner + viewers); (2){" "}
                <C>StipendRFQ</C> holds each seller&apos;s quote (that seller only) and post-settlement winner flags (owner only); (3){" "}
                <C>cUSDCMock</C> holds escrow <C>received</C> (owner + viewers) and each seller&apos;s <C>payout[i]</C> (that seller only —
                never the owner). The AI operator holds <strong>zero</strong> FHE ACL grants.
              </li>
              <li>
                <strong>Explicit inference &amp; privacy limits:</strong> FHE hides quote amounts, clearing prices, and caps, not public
                metadata (seller addresses, participation, timing, gas). A winning seller learns its own payout (in second-price mode, the
                second-lowest quote); a losing seller learns only that its payout is 0 (outbid, lost an index tie, over cap, tripwire locked,
                or owner balance short). Delivery happens off chain, so observing who delivers reveals the winner to the AI operator. Gas is{" "}
                <em>not</em> a privacy guarantee (cold/warm storage differs slightly); HCU is outcome-independent.
              </li>
              <li>
                <strong>Measured FHE costs (chain 97 fork &amp; live):</strong> 3-seller first-price + tripwire settles at{" "}
                <C>4,725,196</C> HCU (<C>2,013,000</C> depth); second-price + tripwire at <C>5,161,196</C>–<C>5,161,292</C> HCU (
                <C>2,230,000</C> depth, 44.6% of the 5M depth cap); worst-case 3-viewer + period rollover + fresh sellers at <C>5,443,324</C>{" "}
                HCU (27.2% of the 20M per-tx cap).
              </li>
              <li>
                <strong>MCP procurement tools &amp; trust boundary:</strong> When configured with <C>STIPEND_RFQ_ADDRESS</C> and pre-approved
                provider profiles, <C>@stipend-protocol/mcp</C> exposes seven narrowly scoped tools (<C>stipend_rfq_list_providers</C>,{" "}
                <C>stipend_rfq_create_request</C>, <C>stipend_rfq_status</C>, <C>stipend_rfq_request_quotes</C>,{" "}
                <C>stipend_rfq_settle</C>, <C>stipend_rfq_receipt</C>, <C>stipend_rfq_retrieve_service</C>). It refuses owner or seller
                private keys, strips forbidden plaintext price fields, persists crash-recovery journals by <C>orderRef</C>, and wraps
                delivered reports in <C>trustBoundary: &quot;untrusted_supplier_data&quot;</C>.
              </li>
              <li>
                <strong>Owner-bound deployment:</strong> The reference contract <C>{ADDRESSES.rfq}</C> is permanently bound to its deployer.
                Any buyer wallet can deploy its own dedicated <C>StipendRFQ</C> directly from{" "}
                <Link href="/procurement" className="underline">/procurement</Link>, while suppliers quote and verify payouts on{" "}
                <Link href="/procurement/seller" className="underline">/procurement/seller</Link>.
              </li>
            </ul>
          </section>

          <section>
            <H2 id="leak-lab">How the Leak Lab works</H2>
            <P>
              The <Link href="/leak-lab" className="underline">Leak Lab</Link> runs the same purchase twice on chain 97. A throwaway owner (funded by
              the visitor&apos;s wallet with one transaction) approves its agent for 50.00 USDCMock in public, and creates a Stipend allowance
              with the same 50.00 cap, encrypted. A seller bot on this site&apos;s server (the demo merchant&apos;s key; deterministic rules, no
              LLM, it never sends a transaction) reads <C>allowance()</C> and <C>balanceOf()</C> and quotes 90% of the visible ceiling; for the
              Stipend allowance it reads the cap handles, checks <C>ACL.persistAllowed(handle, seller)</C> (false) and attempts a user
              decryption, which the Zama SDK refuses after checking the same on-chain ACL (<C>AclUserDecryptionError</C>), before any request
              reaches the relayer. A request sent to the relayer anyway would face the same ACL; that path is not exercised here. The bot quotes
              the list price; the agent pays it through Stipend and the seller decrypts its receipt.
            </P>
            <P>
              Visitors without a wallet see a run recorded with the same code (every transaction linked) and can repeat the bot&apos;s reads live.
              What it does not show: that caps cannot be inferred. A seller can still guess high and see whether the payment comes back as 0,
              at the price of lost sales and payment attempts.
            </P>
          </section>

          <section>
            <H2 id="merchant-storage">Merchant invoices without a database</H2>
            <P>
              Serverless functions run in many short-lived instances, so an in-memory invoice store cannot enforce single use. The demo merchant
              therefore uses <strong>signed invoices</strong>: the invoice secret is 32 bytes that encode the price, the expiry, the bound
              allowance and a random nonce, followed by an 80-bit HMAC tag over those bytes plus the chain, Stipend, token, payTo and the resource.
              Only the server key can produce a valid secret, and only <C>keccak256(secret)</C> is public.
            </P>
            <ul className="mt-4 list-disc space-y-2 pl-5 text-[15px] leading-relaxed text-ink-2">
              <li>An observer who sees a payment on chain has its transaction hash and invoice id, not the secret: it gets a fresh 402 and nothing else.</li>
              <li>Two different proofs cannot redeem one payment: the secret is the keccak preimage of the on-chain invoice id.</li>
              <li>A forged invoice (a lower price, another product) fails the HMAC check before any chain read.</li>
              <li>
                The chain enforces single payment per (allowance, merchant, invoice). The merchant does not remember deliveries:{" "}
                <strong>anyone holding a valid proof</strong> (the buyer, or anyone the buyer shares it with) can present it again until 10
                minutes after the invoice expired. Each presentation re-verifies the payment on chain and returns the identical response: the
                demo merchant builds it only from the verified payment (invoice id, transaction, block), never from the clock. The decrypted
                receipt is cached in the server process, so a replay does not decrypt again.
              </li>
              <li>
                Trade-off: fine for data and API calls (sharing the proof is no different from sharing the response); not for goods that must
                be delivered once.
                Those need a shared store with an atomic compare-and-set (Redis, a SQL row update), which the SDK supports through its{" "}
                <C>InvoiceStore</C> interface.
              </li>
            </ul>
          </section>

          <section>
            <H2 id="addresses">Contracts and endpoints</H2>
            <div className="mt-5">
              <ContractList />
            </div>
            <dl className="mt-5 grid gap-2 text-[14px] text-ink-2 sm:grid-cols-[200px_1fr]">
              <dt className="font-medium text-ink">Chain-97 RPC</dt>
              <dd className="font-mono text-[13px]">{RPC_URL}</dd>
              <dt className="font-medium text-ink">Fallback RPCs (reads, sends)</dt>
              <dd className="break-all font-mono text-[13px]">{RPC_FALLBACK_URLS.join(", ")}</dd>
              <dt className="font-medium text-ink">Zama relayer</dt>
              <dd className="font-mono text-[13px]">{RELAYER_URL}</dd>
              <dt className="font-medium text-ink">FHE key bucket</dt>
              <dd className="break-all font-mono text-[13px]">{KEY_BUCKET_URL}</dd>
              <dt className="font-medium text-ink">Sepolia RPC (verifies Zama&apos;s public key)</dt>
              <dd className="font-mono text-[13px]">{SEPOLIA_RPC_URL}</dd>
              <dt className="font-medium text-ink">FHEVM executor</dt>
              <dd>
                <AddressLink address={ADDRESSES.executor} full />
              </dd>
              <dt className="font-medium text-ink">Input verifier</dt>
              <dd>
                <AddressLink address={ADDRESSES.inputVerifier} full />
              </dd>
              <dt className="font-medium text-ink">Confidential token registry</dt>
              <dd>
                <AddressLink address={ADDRESSES.registry} full />
              </dd>
            </dl>
          </section>

          <section>
            <H2 id="local">Run it locally</H2>
            <Code label="shell">{`pnpm install
cp .env.example .env          # testnet-only keys; MERCHANT_PRIVATE_KEY for the demo merchant
pnpm web:build                # builds @stipend-protocol/sdk, then the app (production)
pnpm web:start                # http://localhost:3000

pnpm test                     # SDK and web unit tests (no network)
pnpm web:e2e                  # Playwright on chain 97: spends a little tBNB`}</Code>
            <P>
              The browser needs to reach the chain-97 RPCs, the Zama relayer, Zama&apos;s key bucket and a Sepolia RPC; the app&apos;s
              Content-Security-Policy allows exactly those. The Sepolia RPC is there because the Zama SDK&apos;s chain-97 preset checks the FHE
              public key it downloads against Zama&apos;s KMSGeneration contract on Ethereum Sepolia before encrypting anything with it. The site is served cross-origin isolated (COOP + COEP credentialless) so encryption
              can use threads; browsers without support fall back to one thread.
            </P>
          </section>

          <section>
            <H2 id="readiness">Costs and mainnet readiness</H2>
            <ul className="mt-4 list-disc space-y-2 pl-5 text-[15px] leading-relaxed text-ink-2">
              <li>
                <C>pay</C>: about 1.67M HCU (1.83M with a period rollover) of the 20M per-transaction limit; ~900k gas, about 0.0001 tBNB at
                0.12 gwei. <C>createAllowance</C>: 162k HCU, ~620k gas (623,024 measured).
              </li>
              <li>Contracts: no proxy, no global admin, no owner key. Each allowance belongs to its creator.</li>
              <li>Tests: Foundry unit, ACL-matrix, security and fuzz suites with a mock FHEVM, fork tests against the real cUSDCMock; SDK unit tests; a one-command testnet E2E; Playwright on this app.</li>
              <li>Stipend&apos;s own addresses and deploy block come from one generated file (<C>packages/sdk/src/generated/deployments.ts</C>, generated from <C>contracts/deployments/97.json</C>); the app and the SDK read them from there. Zama&apos;s protocol addresses and endpoints are Zama&apos;s published chain-97 constants. A mainnet deployment is a new deployment file plus Zama&apos;s mainnet constants, once Zama&apos;s protocol is available on BNB Chain mainnet (no date is assumed here).</li>
              <li>
                Not audited. Testnet only. See the <ExternalLink href="https://docs.zama.org/protocol">Zama protocol docs</ExternalLink> for the
                FHEVM trust model.
              </li>
            </ul>
          </section>
        </article>
      </div>
    </div>
  );
}
