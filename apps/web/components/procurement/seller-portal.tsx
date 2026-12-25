"use client";
/**
 * Stipend V4 Seller Portal (`/procurement/seller`).
 *
 * Security & privacy invariants:
 * - Wallet / role switching ALWAYS clears React decrypted state (via `key={address}`) and calls `forgetAccounts`
 *   symmetrically on mount and unmount (preserving V3's Demo Agent key if present) so private cached state NEVER
 *   leaks between Buyer and Seller or between seller wallets.
 * - A seller NEVER sees other suppliers' plaintext quotes, owner spending caps, owner winner flags, or other sellers' payouts.
 * - Decryption is NEVER automatic: seller explicitly decrypts own quote (`StipendRFQ` context) or own payout (`cUSDCMock` token context).
 * - Service delivery is strictly gated on `verification.deliveryAuthorized === true && verification.payout > 0n` in the
 *   current session; receipts stay strictly in-memory (`deliveredReceipt`) with zero `localStorage` persistence of private fields.
 * - All SDK/wallet/KMS errors from `useRunner` are surfaced via `<RunSteps error={actionError ?? runner.error} />`.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { getAddress, isAddress, isAddressEqual, zeroHash } from "viem";
import type { Address, Hex, WalletClient } from "viem";
import { useConnection, useWalletClient } from "wagmi";
import { ContractRevertError, StipendError, assessRfqLifecycle, stipendRfqAbi } from "@stipend-protocol/sdk";
import type {
  AllowanceInfo,
  PendingRfqTx,
  RfqContractState,
  RfqPublicRecord,
  SellerPayoutVerification,
  TxReceiptRecovery,
} from "@stipend-protocol/sdk";
import { publicClient } from "@/lib/chain";
import { ADDRESSES, CHAIN_ID, TBNB_FAUCET_URL, TOKEN_SYMBOL } from "@/lib/config";
import { demoAgentAddress, loadDemoAgentKey } from "@/lib/demo-agent";
import { fheStore, forgetAccounts } from "@/lib/fhe-runtime";
import { errorMessage, formatDate, formatToken, parseTokenInput, relativeTime, shortHex, tokenInputError } from "@/lib/format";
import { useRefreshAfterTx, withDecryptSteps } from "@/lib/owner-session";
import { VERIFIED_EVIDENCE } from "@/lib/rfq/evidence";
import {
  assertVerifiedBrowserRfq,
  findRfqSettlementTxHash,
  readRfqDashboardSnapshot,
  recoverBrowserRfqTx,
  resolveProcurementDisplayState,
  resolveVerificationBadge,
  rfqSellerClient,
} from "@/lib/rfq/session";
import { DeliveryClientError, signAndFulfillDelivery } from "@/lib/rfq/delivery-client";
import { resolveSellerDeliveryBadge } from "@/lib/rfq/delivery-protocol";
import type { StoredDeliveryRecord } from "@/lib/rfq/delivery-protocol";
import {
  forgetRfqAddress,
  loadPendingTxs,
  loadSavedRfqAddresses,
  rememberRfqAddress,
  removePendingTx,
  upsertPendingTx,
} from "@/lib/rfq/storage";
import { useRunner } from "@/lib/use-runner";
import { reconnectStore } from "@/lib/wallets";
import { CopyButton, SealedValue, useMounted, useNowSeconds } from "../client-ui";
import { ConnectButton } from "../connect-button";
import { RunSteps } from "../console/run-steps";
import { FheBanner } from "../fhe-status";
import { AddressLink, Badge, Button, Card, ExternalLink, Eyebrow, Field, SealGlyph, TxLink, cx, inputClass } from "../ui";

type SellerMode = "replay" | "live";

export function SellerProcurementPortal() {
  const qc = useQueryClient();
  const mounted = useMounted();
  const { address, chainId, status } = useConnection();
  const { data: walletClient } = useWalletClient({ chainId: CHAIN_ID });
  const reconnectPending = useSyncExternalStore(
    reconnectStore.subscribe,
    reconnectStore.getSnapshot,
    reconnectStore.getServerSnapshot,
  );
  const [mode, setMode] = useState<SellerMode>("live");
  const prevWalletChainRef = useRef<string | null>(null);

  // H-01-R4: Invalidate stale cached verification snapshots immediately on wallet or network switch,
  // excluding the newly mounted workspace's `(chainId, address)` query so child-before-parent effects never cancel it.
  useEffect(() => {
    const key = `${address ?? "disconnected"}:${chainId ?? "none"}`;
    if (prevWalletChainRef.current !== null && prevWalletChainRef.current !== key) {
      qc.removeQueries({
        queryKey: ["rfq-snapshot"],
        predicate: (q) => q.queryKey[1] !== chainId || q.queryKey[3] !== address,
      });
    }
    prevWalletChainRef.current = key;
  }, [address, chainId, qc]);

  // Drop FHE clients & cached permits symmetrically on mount/wallet-change/unmount while preserving V3's Demo Agent.
  useEffect(() => {
    const keep: string[] = [];
    if (address) keep.push(address);
    const dk = loadDemoAgentKey();
    if (dk) keep.push(demoAgentAddress(dk));
    forgetAccounts(keep);
    return () => {
      const unmountKeep: string[] = [];
      const k = loadDemoAgentKey();
      if (k) unmountKeep.push(demoAgentAddress(k));
      forgetAccounts(unmountKeep);
    };
  }, [address]);

  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
      {/* Header & Role Switch */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-6">
        <div className="max-w-3xl">
          <Eyebrow>Stipend V4 · Supplier Workflow</Eyebrow>
          <h1 className="mt-2 font-display text-3xl font-medium tracking-tight text-ink sm:text-4xl">
            Encrypt your bid locally. Deliver only after verified payout.
          </h1>
          <p className="mt-3 text-[15px] leading-relaxed text-ink-2">
            Approved suppliers inspect invited RFQs, encrypt their quote inside this browser before submitting on chain, and after FHE
            settlement decrypt only their own <code className="font-mono text-[13px]">{TOKEN_SYMBOL}</code> payout handle to decide whether to
            deliver the service.
          </p>
        </div>

        <nav aria-label="Procurement role" className="inline-flex rounded-full border border-line bg-card p-1">
          <Link
            href="/procurement"
            className="rounded-full px-3.5 py-1.5 text-[13px] font-medium text-ink-2 hover:text-ink"
          >
            Buyer &amp; Owner
          </Link>
          <Link
            href="/procurement/seller"
            aria-current="page"
            className="rounded-full bg-ink px-3.5 py-1.5 text-[13px] font-medium text-paper"
          >
            Seller Portal
          </Link>
        </nav>
      </div>

      {/* Mode Switch */}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-[var(--radius-card)] border border-line bg-card px-4 py-3">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Seller portal mode">
          <button
            type="button"
            onClick={() => setMode("live")}
            aria-pressed={mode === "live"}
            className={cx(
              "rounded-full px-4 py-1.5 text-[13px] font-medium transition-colors",
              mode === "live" ? "bg-ink text-paper" : "bg-paper-2 text-ink-2 hover:text-ink",
            )}
          >
            Live Seller Wallet (BSC Testnet 97)
          </button>
          <button
            type="button"
            onClick={() => setMode("replay")}
            aria-pressed={mode === "replay"}
            className={cx(
              "rounded-full px-4 py-1.5 text-[13px] font-medium transition-colors",
              mode === "replay" ? "bg-seal text-white" : "bg-paper-2 text-ink-2 hover:text-ink",
            )}
          >
            Verified Seller Evidence (No wallet)
          </button>
        </div>
        <p className="text-[12.5px] text-muted">
          Switching between Buyer and Seller clears all connected-wallet FHE permits and decrypted values in memory.
        </p>
      </div>

      {mode === "replay" ? (
        <VerifiedSellerEvidence />
      ) : !mounted || status === "reconnecting" || (reconnectPending && status !== "connected") ? (
        <Card className="mt-6 p-8 text-sm text-muted">Looking for your wallet…</Card>
      ) : status !== "connected" || !address ? (
        <Card className="mt-6 grid gap-8 p-8 md:grid-cols-[1.2fr_1fr]">
          <div>
            <Badge tone="ink">Supplier Wallet · Chain 97</Badge>
            <h2 className="mt-3 font-display text-3xl">Connect an approved supplier wallet</h2>
            <p className="mt-3 text-[15px] leading-relaxed text-ink-2">
              Only wallets invited to an RFQ (and approved by the contract owner at the RFQ&apos;s snapshot epoch) can submit encrypted quotes
              and decrypt their own settlement payout. No wallet on hand? Switch to{" "}
              <button type="button" onClick={() => setMode("replay")} className="text-seal-ink underline decoration-seal/40 underline-offset-4">
                Verified Seller Evidence
              </button>
              .
            </p>
            <div className="mt-6">
              <ConnectButton size="lg" connectingNote />
            </div>
          </div>
          <div className="rounded-xl border border-line bg-paper/60 p-5 text-[13.5px] text-ink-2">
            <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-seal">Seller privacy boundary</p>
            <ul className="mt-3 list-disc space-y-2 pl-5">
              <li>You can decrypt only <strong>your own quote</strong> (StipendRFQ context) and <strong>your own payout</strong> (token context).</li>
              <li>You can <strong>never</strong> decrypt rival bids, owner spending caps, owner winner flags, or other sellers&apos; payouts.</li>
              <li>If your decrypted payout is <strong className="text-seal-ink">0.00</strong>, refuse delivery.</li>
            </ul>
            <p className="mt-3 text-[12px] text-muted">
              Need gas? <ExternalLink href={TBNB_FAUCET_URL}>BNB Chain testnet faucet</ExternalLink>.
            </p>
          </div>
        </Card>
      ) : chainId !== CHAIN_ID ? (
        <Card className="mt-6 flex flex-col items-start gap-4 p-8">
          <h2 className="font-display text-2xl">Switch to BNB Smart Chain testnet (chain 97)</h2>
          <p className="max-w-xl text-sm text-ink-2">Stipend V4 runs strictly on BSC Testnet (chain 97).</p>
          <ConnectButton size="md" />
        </Card>
      ) : !walletClient ? (
        <Card className="mt-6 p-8 text-sm text-muted">Connecting to your wallet…</Card>
      ) : (
        <LiveSellerWorkspace key={`${address}:${chainId}`} sellerAddress={address} chainId={chainId} walletClient={walletClient} />
      )}
    </div>
  );
}

/** No-wallet evidence view showing ONLY what each individual seller could (and could NOT) decrypt on Dec 20. */
function VerifiedSellerEvidence() {
  const [selectedSellerIdx, setSelectedSellerIdx] = useState<0 | 1 | 2>(0);
  const seller = VERIFIED_EVIDENCE.addresses.sellers[selectedSellerIdx];

  return (
    <Card className="mt-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Badge tone="moss">Verified On-Chain Seller Perspective · Dec 20, 2026</Badge>
          <h2 className="mt-2 font-display text-2xl font-medium">What one supplier can (and cannot) see</h2>
          <p className="mt-1 max-w-2xl text-[13.5px] text-ink-2">
            Pick one of the three independent test seller wallets from the verified chain-97 run. Each seller sees <strong>only</strong> its
            own quote and its own payout; rival bids, owner caps, winner flags, and encrypted policy causes remain sealed. (Note: per{" "}
            <code className="font-mono text-[12px]">LIVE-VALIDATION.md</code>, the Dec 20 run verified on-chain payouts and ACL refusals; the
            delivery column shows the off-chain delivery gate rule derived from each verified payout.)
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Select seller perspective">
          {VERIFIED_EVIDENCE.addresses.sellers.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={selectedSellerIdx === s.index}
              aria-controls="verified-seller-panel"
              onClick={() => setSelectedSellerIdx(s.index)}
              className={cx(
                "rounded-full border px-3 py-1.5 text-[12.5px] font-medium",
                selectedSellerIdx === s.index ? "border-ink bg-ink text-paper" : "border-line-2 bg-paper text-ink-2 hover:text-ink",
              )}
            >
              Seller {s.index}: {s.name}
            </button>
          ))}
        </div>
      </div>

      <div id="verified-seller-panel" role="tabpanel">
        <p className="mt-3 text-[12.5px] text-muted">
          Wallet: <AddressLink address={seller.address} full /> · Specialty: {seller.specialty}
        </p>

        <div className="mt-4 overflow-x-auto rounded-xl border border-line">
          <table className="w-full min-w-[740px] text-left text-[13px]">
            <thead className="bg-paper-2/70 font-mono text-[11px] uppercase tracking-[0.12em] text-muted">
              <tr>
                <th className="px-3.5 py-2.5">Scenario (Public pricing)</th>
                <th className="px-3.5 py-2.5">My own quote &amp; tx</th>
                <th className="px-3.5 py-2.5">Rival quotes &amp; owner caps</th>
                <th className="px-3.5 py-2.5">My decrypted payout</th>
                <th className="px-3.5 py-2.5">Delivery rule (from verified payout)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line bg-card">
              {VERIFIED_EVIDENCE.scenarios.map((sc) => {
                const myQuote = sc.disclosedQuotes[selectedSellerIdx];
                const myPayout = sc.sellerPayouts[selectedSellerIdx];
                const authorized = sc.deliveryAuthorized[selectedSellerIdx];
                return (
                  <tr key={sc.id}>
                    <td className="px-3.5 py-3">
                      <p className="font-semibold text-ink">
                        {sc.id} (RFQ #{sc.rfqId})
                      </p>
                      <p className="text-[11.5px] text-muted">{sc.publicPricingLabel}</p>
                    </td>
                    <td className="px-3.5 py-3 font-mono tabular">
                      {formatToken(myQuote)} {TOKEN_SYMBOL}
                      <div className="text-[11px] text-muted">
                        <TxLink hash={sc.quoteTxs[selectedSellerIdx]} label="quote tx" /> ·{" "}
                        <TxLink hash={sc.settleTx} label="settle tx" />
                      </div>
                    </td>
                    <td className="px-3.5 py-3">
                      <span className="inline-flex items-center gap-1 rounded-full border border-seal/25 bg-seal-wash px-2 py-0.5 font-mono text-[11px] text-seal-ink">
                        <SealGlyph className="size-3" /> ACL DENIED
                      </span>
                    </td>
                    <td className="px-3.5 py-3 font-mono tabular">
                      <span className={authorized ? "font-semibold text-moss" : "font-semibold text-seal-ink"}>
                        {formatToken(myPayout)} {TOKEN_SYMBOL}
                      </span>
                    </td>
                    <td className="px-3.5 py-3 text-[12.5px] text-ink-2">
                      {authorized ? (
                        <>
                          <strong className="text-moss">DELIVERY AUTHORIZED</strong> —{" "}
                          {sc.pricing === "second_price"
                            ? `Verified payout (${formatToken(myPayout)}) >= own bid (${formatToken(myQuote)}), revealing the second-lowest floored bid.`
                            : "Verified payout equals own first-price bid; exact rival quote values stay unknown."}
                        </>
                      ) : (
                        <>
                          <strong className="text-seal-ink">REFUSE (HTTP 402 rule)</strong> — 0.00 payout does not distinguish losing the
                          auction from cap breach, tripwire lock, or short owner balance.
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </Card>
  );
}

/** Live wallet-connected Seller Workspace (keyed by sellerAddress). */
function LiveSellerWorkspace({
  sellerAddress,
  chainId,
  walletClient,
}: {
  readonly sellerAddress: Address;
  readonly chainId: number;
  readonly walletClient: WalletClient;
}) {
  const qc = useQueryClient();
  const liveNow = useNowSeconds(1000);
  useRefreshAfterTx([["rfq-snapshot"], ["seller-auth", sellerAddress]]);

  const [savedAddresses, setSavedAddresses] = useState<Address[]>(() => loadSavedRfqAddresses(sellerAddress));
  const [selectedRfq, setSelectedRfq] = useState<Address>(() => savedAddresses[0] ?? ADDRESSES.rfq);
  const pendingPersistRfqRef = useRef<Address | null>(null);
  const [customAddr, setCustomAddr] = useState("");
  const [customAddrError, setCustomAddrError] = useState<string | null>(null);
  const [pendingTxs, setPendingTxs] = useState<PendingRfqTx[]>(() => loadPendingTxs(sellerAddress, selectedRfq));
  const [recoveryResults, setRecoveryResults] = useState<Record<string, TxReceiptRecovery>>({});

  function selectRfq(addr: Address, options?: { readonly persistWhenVerified?: boolean }) {
    qc.removeQueries({ queryKey: ["rfq-snapshot"] });
    setSelectedRfq(addr);
    pendingPersistRfqRef.current = options?.persistWhenVerified ? addr : null;
    setPendingTxs(loadPendingTxs(sellerAddress, addr));
    setRecoveryResults({});
  }

  const snapshot = useQuery({
    queryKey: ["rfq-snapshot", chainId, selectedRfq, sellerAddress],
    queryFn: async () => {
      const data = await readRfqDashboardSnapshot(selectedRfq);
      // L-02: Only persist custom loaded addresses to localStorage AFTER cryptographic verification succeeds.
      if (
        data.verification.status === "verified" &&
        pendingPersistRfqRef.current &&
        isAddressEqual(pendingPersistRfqRef.current, selectedRfq)
      ) {
        pendingPersistRfqRef.current = null;
        setSavedAddresses(rememberRfqAddress(sellerAddress, selectedRfq));
      }
      return data;
    },
    staleTime: 0,
    refetchInterval: 20_000,
  });

  const verification = snapshot.data?.verification;
  const verificationBadge = resolveVerificationBadge(
    verification,
    snapshot.isPending,
    snapshot.isError,
    snapshot.isError ? errorMessage(snapshot.error) : undefined,
  );
  const isVerifiedContract = verificationBadge.allowSensitiveActions;

  const authQuery = useQuery({
    queryKey: ["seller-auth", CHAIN_ID, sellerAddress, selectedRfq],
    enabled: isVerifiedContract,
    queryFn: async () => {
      const pc = publicClient();
      const [approved, epoch] = await Promise.all([
        pc.readContract({ address: selectedRfq, abi: stipendRfqAbi, functionName: "approvedSeller", args: [sellerAddress] }),
        pc.readContract({ address: selectedRfq, abi: stipendRfqAbi, functionName: "sellerEpoch", args: [sellerAddress] }),
      ]);
      return { approved, epoch };
    },
    refetchInterval: 30_000,
  });

  const invitedRfqs = isVerifiedContract
    ? (snapshot.data?.rfqs ?? []).filter((r) => r.sellers.some((s) => isAddressEqual(s, sellerAddress)))
    : [];

  const refresh = () => {
    setPendingTxs(loadPendingTxs(sellerAddress, selectedRfq));
    void qc.invalidateQueries({ queryKey: ["rfq-snapshot", chainId, selectedRfq, sellerAddress] });
    void qc.invalidateQueries({ queryKey: ["seller-auth", CHAIN_ID, sellerAddress, selectedRfq] });
  };

  async function handleReconcile(tx: PendingRfqTx) {
    if (!tx.txHash) {
      setPendingTxs(removePendingTx(sellerAddress, tx.id, selectedRfq));
      return;
    }
    const rec = await recoverBrowserRfqTx(tx.txHash, tx.rfqAddress, snapshot.data?.state?.stipend);
    setRecoveryResults((prev) => ({ ...prev, [tx.id]: rec }));
    if (rec.state === "confirmed" || rec.state === "reverted") {
      setPendingTxs(
        upsertPendingTx(
          sellerAddress,
          { ...tx, status: rec.state === "confirmed" ? "confirmed" : "failed" },
          selectedRfq,
        ),
      );
      refresh();
    }
  }

  const unresolved = pendingTxs.filter(
    (t) => t.action === "submit_quote" && isAddressEqual(t.rfqAddress, selectedRfq) && t.status === "submitted",
  );
  const resolved = pendingTxs.filter(
    (t) => t.action === "submit_quote" && isAddressEqual(t.rfqAddress, selectedRfq) && (t.status === "confirmed" || t.status === "failed") && Boolean(recoveryResults[t.id]),
  );

  // Advance chain timestamp locally between 20s RPC snapshots so countdowns & deadline gates stay accurate.
  const effectiveNow = snapshot.data ? Math.max(snapshot.data.chainNow, liveNow) : liveNow;

  return (
    <div className="mt-6 space-y-6">
      <FheBanner />

      {(unresolved.length > 0 || resolved.length > 0) && (
        <Card className="border-brass/40 bg-brass-wash/50 p-4">
          <Badge tone="brass">Interrupted quote transaction</Badge>
          <p className="mt-1 text-[13px] text-ink">
            {unresolved.length > 0
              ? "Check on-chain confirmation before submitting another quote."
              : "Reconciled quote transaction verdict:"}
          </p>
          <ul className="mt-2 space-y-2 text-[12.5px]">
            {[...unresolved, ...resolved].map((tx) => {
              const rec = recoveryResults[tx.id];
              return (
                <li key={tx.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-card px-3 py-2">
                  <div>
                    <span className="font-mono font-medium">RFQ #{tx.rfqId ?? "?"}</span>
                    {tx.txHash && (
                      <span className="ml-2">
                        <TxLink hash={tx.txHash} />
                      </span>
                    )}
                    {rec && (
                      <span className="ml-2 font-mono text-[11px] text-brass">
                        ({rec.state}
                        {rec.state === "unknown" ? `: ${rec.reason}` : ""})
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {tx.status === "submitted" && (
                      <Button variant="outline" size="sm" onClick={() => void handleReconcile(tx)}>
                        Check receipt
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setPendingTxs(removePendingTx(sellerAddress, tx.id, selectedRfq))}
                    >
                      Dismiss
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      {/* Seller Contract & Authorization Header */}
      <Card className="p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <Eyebrow>Supplier Identity &amp; Target Contract</Eyebrow>
            <h2 className="mt-1 font-display text-2xl font-medium">
              Connected seller <AddressLink address={sellerAddress} />
            </h2>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-[13px]">
              <Badge tone={verificationBadge.tone} data-testid="seller-verification-badge">
                {verificationBadge.label}
              </Badge>
              {!isVerifiedContract ? null : authQuery.isPending ? (
                <Badge tone="neutral">Checking approval…</Badge>
              ) : authQuery.isError ? (
                <Badge tone="seal">Approval read failed: {errorMessage(authQuery.error)}</Badge>
              ) : authQuery.data?.approved ? (
                <Badge tone="moss">Approved seller (epoch {authQuery.data.epoch.toString()})</Badge>
              ) : (
                <Badge tone="brass">Not currently approved on {shortHex(selectedRfq)}</Badge>
              )}
              <span className="text-muted">Contract: <AddressLink address={selectedRfq} /></span>
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={refresh}>
            Refresh
          </Button>
        </div>

        {/* Select contract */}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => selectRfq(ADDRESSES.rfq)}
            className={cx(
              "rounded-full border px-3 py-1.5 font-mono text-[12px]",
              isAddressEqual(selectedRfq, ADDRESSES.rfq) ? "border-ink bg-ink text-paper" : "border-line-2 bg-paper text-ink-2 hover:text-ink",
            )}
          >
            Reference {shortHex(ADDRESSES.rfq)}
          </button>
          {savedAddresses
            .filter((a) => !isAddressEqual(a, ADDRESSES.rfq))
            .map((a) => (
              <span key={a} className="inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => selectRfq(a)}
                  className={cx(
                    "rounded-full border px-3 py-1.5 font-mono text-[12px]",
                    isAddressEqual(selectedRfq, a) ? "border-ink bg-ink text-paper" : "border-line-2 bg-paper text-ink-2 hover:text-ink",
                  )}
                >
                  Saved {shortHex(a)}
                </button>
                <button
                  type="button"
                  aria-label={`Remove saved contract ${a}`}
                  onClick={() => {
                    const next = forgetRfqAddress(sellerAddress, a);
                    setSavedAddresses(next);
                    if (isAddressEqual(selectedRfq, a)) selectRfq(ADDRESSES.rfq);
                  }}
                  className="rounded-full px-1.5 py-0.5 text-[11px] text-muted hover:bg-paper-2 hover:text-ink"
                >
                  ×
                </button>
              </span>
            ))}
          <form
            className="flex flex-wrap items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = customAddr.trim();
              if (!isAddress(trimmed)) {
                setCustomAddrError("Enter a valid 0x EVM address.");
                return;
              }
              setCustomAddrError(null);
              const c = getAddress(trimmed);
              selectRfq(c, { persistWhenVerified: true });
              setCustomAddr("");
            }}
          >
            <input
              aria-label="Load StipendRFQ contract address"
              aria-invalid={Boolean(customAddrError)}
              placeholder="Load 0x… StipendRFQ"
              value={customAddr}
              onChange={(e) => {
                setCustomAddr(e.target.value);
                if (customAddrError) setCustomAddrError(null);
              }}
              className={cx(inputClass, "h-8 w-44 font-mono text-[12px]")}
            />
            <Button type="submit" variant="outline" size="sm">
              Load
            </Button>
          </form>
        </div>
        {customAddrError && (
          <p role="alert" className="mt-1.5 text-[12px] text-seal-ink">
            {customAddrError}
          </p>
        )}
      </Card>

      {/* Invited RFQs */}
      {snapshot.isPending ? (
        <Card className="p-8 text-sm text-muted" data-testid="seller-verification-alert">
          Verifying StipendRFQ runtime bytecode and loading invited procurement requests…
        </Card>
      ) : snapshot.isError ? (
        <Card className="border-brass/40 bg-brass-wash/50 p-6 text-sm text-ink" data-testid="seller-verification-alert">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold text-brass">Verification unavailable — quote submission blocked</p>
            <Button variant="outline" size="sm" onClick={refresh}>
              Retry verification
            </Button>
          </div>
          <p className="mt-1 text-ink-2">Could not verify StipendRFQ: {errorMessage(snapshot.error)}</p>
        </Card>
      ) : !isVerifiedContract || !snapshot.data.state ? (
        <Card
          className={cx(
            "p-6 text-sm text-ink",
            verificationBadge.tone === "brass"
              ? "border-brass/40 bg-brass-wash/50"
              : "border-seal/40 bg-seal-wash/50",
          )}
          data-testid="seller-verification-alert"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className={cx("font-semibold", verificationBadge.tone === "brass" ? "text-brass" : "text-seal-ink")}>
              {verificationBadge.label} — quote submission blocked
            </p>
            <Button variant="outline" size="sm" onClick={refresh}>
              Retry verification
            </Button>
          </div>
          <p className="mt-1 text-ink-2">{verificationBadge.detail}</p>
        </Card>
      ) : invitedRfqs.length === 0 ? (
        <Card className="p-8 text-center text-sm text-muted">
          This wallet (<span className="font-mono">{shortHex(sellerAddress)}</span>) is not invited to any RFQ on{" "}
          <span className="font-mono">{shortHex(selectedRfq)}</span>. Load the buyer&apos;s deployed StipendRFQ address above or switch to an
          invited seller wallet.
        </Card>
      ) : (
        <div className="space-y-4">
          {invitedRfqs.map((rec) => (
            <SellerRfqCard
              key={`${selectedRfq}-${rec.rfqId.toString()}`}
              sellerAddress={sellerAddress}
              walletClient={walletClient}
              contractState={snapshot.data.state!}
              record={rec}
              boundAllowance={snapshot.data.boundAllowance}
              boundViewers={snapshot.data.boundViewers}
              escrowAllowed={snapshot.data.escrowAllowed}
              nowSeconds={effectiveNow}
              hasPendingRecovery={unresolved.some((p) => p.rfqId === rec.rfqId.toString())}
              onChanged={refresh}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SellerRfqCard({
  sellerAddress,
  walletClient,
  contractState,
  record,
  boundAllowance,
  boundViewers,
  escrowAllowed,
  nowSeconds,
  hasPendingRecovery,
  onChanged,
}: {
  readonly sellerAddress: Address;
  readonly walletClient: WalletClient;
  readonly contractState: RfqContractState;
  readonly record: RfqPublicRecord;
  readonly boundAllowance: AllowanceInfo | null;
  readonly boundViewers: readonly Address[];
  readonly escrowAllowed: boolean;
  readonly nowSeconds: number;
  readonly hasPendingRecovery: boolean;
  readonly onChanged: () => void;
}) {
  const runner = useRunner();
  const fheState = useSyncExternalStore(fheStore.subscribe, fheStore.getSnapshot, fheStore.getServerSnapshot);
  const [activeAction, setActiveAction] = useState<"quote" | "decrypt_quote" | "verify_payout" | "deliver" | null>(null);
  const [quoteInput, setQuoteInput] = useState("2.40");
  // Keyed strictly by quoteHandle so replacing a quote never displays a stale decrypted amount!
  const [ownQuoteDecrypted, setOwnQuoteDecrypted] = useState<{ readonly handle: Hex; readonly value: bigint } | null>(null);
  const [payoutVerification, setPayoutVerification] = useState<SellerPayoutVerification | null>(null);
  const [reportTitle, setReportTitle] = useState("BSC Market Intelligence Report — Verified Delivery");
  const [reportSummary, setReportSummary] = useState(
    "Authenticated demo market intelligence report submitted after verifying positive encrypted payout on chain 97.",
  );
  const [reportFindingsText, setReportFindingsText] = useState(
    "DEX 1% depth balanced across BNB/USDT and BNB/USDC pools (synthetic local demo dataset).\nPerpetual funding rate neutral (+0.008% / 8h); stablecoin bridge inflow positive over 24h.",
  );
  const [deliveredReceipt, setDeliveredReceipt] = useState<StoredDeliveryRecord | null>(null);
  const [deliveryErrKind, setDeliveryErrKind] = useState<"verification_failed" | "unavailable" | "retryable" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastTxHash, setLastTxHash] = useState<string | null>(null);

  const myState = record.sellerStates.find((s) => isAddressEqual(s.seller, sellerAddress));
  const assessment = assessRfqLifecycle(record, {
    nowSeconds,
    allowance: boundAllowance ?? undefined,
    viewers: boundViewers,
    operator: contractState.operator,
    escrowAllowedOnAllowlist: escrowAllowed,
  });
  const canSubmit = record.status === "open" && record.bindingCurrent && nowSeconds < record.deadline && Boolean(myState?.authorized);

  const runnerStep = runner.busy
    ? runner.steps.at(-1)?.key === "sign"
      ? "sign"
      : runner.steps.at(-1)?.key === "mine"
        ? "mine"
        : null
    : null;

  // M-03: Keep deliveredReceipt strictly in React in-memory state (NEVER persist private report contents or paid-winner flags in localStorage!).
  const sellerDelivered = Boolean(deliveredReceipt);
  const sellerDeliveryBadge = resolveSellerDeliveryBadge({
    rfqStatus: record.status,
    sellerQuoted: Boolean(myState?.quoted),
    payoutVerified: Boolean(payoutVerification),
    deliveryAuthorized: Boolean(payoutVerification?.deliveryAuthorized),
    delivered: Boolean(payoutVerification?.deliveryAuthorized && sellerDelivered),
    submitErrorKind: deliveryErrKind,
  });

  // NEVER expose `serviceDelivered` before authorized positive payout verification in this session!
  const presentation = resolveProcurementDisplayState({
    record,
    assessment,
    hasPendingRecovery,
    runnerStep,
    sellerDidNotQuote: record.status === "settled" && !myState?.quoted,
    sellerVerified: payoutVerification ? { deliveryAuthorized: payoutVerification.deliveryAuthorized } : null,
    serviceDelivered: Boolean(payoutVerification?.deliveryAuthorized && sellerDelivered),
  });

  const inputErr = quoteInput.trim() ? tokenInputError(quoteInput) : undefined;
  const quoteInputId = `quote-${record.rfqId.toString()}`;
  const visibleOwnQuote =
    ownQuoteDecrypted && myState?.quoted && ownQuoteDecrypted.handle.toLowerCase() === myState.quoteHandle.toLowerCase()
      ? ownQuoteDecrypted.value
      : null;

  async function handleSubmitQuote() {
    setActionError(null);
    runner.reset();
    const amount = parseTokenInput(quoteInput);
    if (!amount) {
      setActionError(inputErr ?? "Enter a positive token amount (up to 6 decimals).");
      return;
    }
    setActiveAction("quote");
    const pendingId = `quote-${record.rfqAddress}-${record.rfqId.toString()}-${Date.now()}`;
    let submittedHash: string | null = null;
    try {
      const ok = await runner.run(async (ctl) => {
        try {
          await assertVerifiedBrowserRfq(record.rfqAddress);
          ctl.step("encrypt", "Encrypting your quote locally in this browser (Zama FHE)");
          const seller = await rfqSellerClient(walletClient, record.rfqAddress, ctl, "sealed quote submission");
          const res = await seller.submitQuote(record.rfqId, amount, {
            onSubmitted: (hash) => {
              submittedHash = hash;
              setLastTxHash(hash);
              upsertPendingTx(sellerAddress, {
                id: pendingId,
                chainId: CHAIN_ID,
                rfqAddress: record.rfqAddress,
                account: sellerAddress,
                action: "submit_quote",
                rfqId: record.rfqId.toString(),
                txHash: hash,
                createdAt: Date.now(),
                status: "submitted",
              });
            },
          });
          setLastTxHash(res.txHash);
          removePendingTx(sellerAddress, pendingId);
          return true;
        } catch (e) {
          if (!submittedHash || e instanceof ContractRevertError) {
            removePendingTx(sellerAddress, pendingId);
          }
          throw e;
        }
      });
      if (ok || submittedHash) onChanged();
    } finally {
      setActiveAction(null);
    }
  }

  async function handleDecryptOwnQuote() {
    if (!myState?.quoted) return;
    setActionError(null);
    setActiveAction("decrypt_quote");
    try {
      await runner.run(async (ctl) => {
        await assertVerifiedBrowserRfq(record.rfqAddress);
        ctl.step("decrypt", "Preparing own quote decryption (StipendRFQ context)");
        const seller = await rfqSellerClient(walletClient, record.rfqAddress, ctl, "own quote decryption");
        const amt = await withDecryptSteps(ctl, sellerAddress, () => seller.decryptOwnQuote(record.rfqId));
        setOwnQuoteDecrypted({ handle: myState.quoteHandle, value: amt });
      });
    } finally {
      setActiveAction(null);
    }
  }

  async function handleVerifyPayout() {
    setActionError(null);
    setActiveAction("verify_payout");
    try {
      await runner.run(async (ctl) => {
        await assertVerifiedBrowserRfq(record.rfqAddress);
        ctl.step("decrypt", "Preparing payout verification (cUSDCMock token context)");
        const seller = await rfqSellerClient(walletClient, record.rfqAddress, ctl, "seller payout verification");
        const verification = await withDecryptSteps(ctl, sellerAddress, () => seller.verifyOwnPayout(record.rfqId));
        setPayoutVerification(verification);
      });
    } finally {
      setActiveAction(null);
    }
  }

  async function handleDeliverReport() {
    setActionError(null);
    setDeliveryErrKind(null);
    if (!payoutVerification?.deliveryAuthorized || payoutVerification.payout <= 0n) return;
    if (!myState?.quoted || myState.payoutHandle === zeroHash) return;
    const title = reportTitle.trim();
    const summary = reportSummary.trim();
    const findings = reportFindingsText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (!title || !summary) {
      setActionError("Enter a report title and summary before submitting delivery.");
      return;
    }
    setActiveAction("deliver");
    try {
      const ok = await runner.run(async (ctl) => {
        try {
          await assertVerifiedBrowserRfq(record.rfqAddress);
          ctl.step("sign", "Sign EIP-712 delivery attestation (zero gas; bound to RFQ, specHash, and payoutHandle)");
          const settlementTxHash = await findRfqSettlementTxHash(record.rfqAddress, record.rfqId);
          const res = await signAndFulfillDelivery({
            walletClient,
            seller: sellerAddress,
            rfqAddress: record.rfqAddress,
            rfqId: record.rfqId,
            specHash: record.specHash,
            payoutHandle: myState.payoutHandle,
            settlementTxHash,
            report: { title, summary, findings },
          });
          setDeliveredReceipt(res.delivery);
          return true;
        } catch (e) {
          if (e instanceof DeliveryClientError) {
            setDeliveryErrKind(e.kind);
          } else if (e instanceof StipendError && e.code === "rfq_unverified_contract") {
            setDeliveryErrKind(e.retryable ? "unavailable" : "verification_failed");
          } else {
            setDeliveryErrKind("retryable");
          }
          throw e;
        }
      });
      if (ok) onChanged();
    } finally {
      setActiveAction(null);
    }
  }

  function closedQuoteReason(): string {
    if (!myState?.authorized) return "Your wallet is no longer authorized at this RFQ's approval epoch.";
    if (!record.bindingCurrent) return "This RFQ's allowance binding epoch is stale; it can only be cancelled.";
    if (assessment.phase === "expired_unsettleable") return "Both quote and settlement windows have expired; this RFQ can no longer settle.";
    if (assessment.phase === "blocked_quorum") return `Quote deadline passed without reaching quorum (${record.quoteCount}/${record.effectiveQuorum}).`;
    if (assessment.phase === "blocked_revoked_seller") return "A quoting supplier was revoked; this RFQ cannot settle.";
    if (assessment.phase === "blocked_allowance_unusable") return "The bound Stipend allowance is currently unusable (paused, revoked, expired, or disallowlisted).";
    if (assessment.phase === "blocked_role_overlap") return "Role overlap detected on the bound allowance; settlement is blocked.";
    return "The quote deadline has passed; ready for buyer/operator FHE settlement.";
  }

  return (
    <Card className="p-5" data-testid={`seller-rfq-${record.rfqId.toString()}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs text-muted">RFQ #{record.rfqId.toString()}</span>
            <Badge tone={presentation.tone}>{presentation.label}</Badge>
            <Badge tone="neutral">{record.pricing === "second_price" ? "Second-price" : "First-price"}</Badge>
            {myState && !myState.authorized && <Badge tone="brass">Revoked / epoch mismatch</Badge>}
          </div>
          <p className="mt-2 flex flex-wrap items-center gap-1.5 font-mono text-[12.5px] text-ink" title={record.specHash}>
            <span>Spec hash: {shortHex(record.specHash, 14, 10)}</span>
            <CopyButton text={record.specHash} label="Copy full hash" />
          </p>
          <p className="mt-1 text-[13px] text-ink-2">
            Quote deadline: {formatDate(record.deadline)} ({relativeTime(record.deadline, nowSeconds)}) · Settle by:{" "}
            {formatDate(record.settleBy)} · Quotes:{" "}
            <strong className="tabular">
              {record.quoteCount} / {record.sellers.length}
            </strong>{" "}
            (quorum {record.effectiveQuorum})
          </p>
          <p className="mt-1 text-[12.5px] text-muted">{presentation.detail}</p>
        </div>
        <div className="text-right text-[12px] text-muted">
          {myState?.quoted ? (
            <Badge tone="seal">Your quote is sealed</Badge>
          ) : (
            <Badge tone="neutral">Not quoted</Badge>
          )}
        </div>
      </div>

      {record.status === "open" && assessment.blockingReasons.length > 0 && !assessment.canSettle && (
        <ul className="mt-3 list-disc space-y-1 rounded-lg border border-brass/30 bg-brass-wash/60 px-4 py-2.5 pl-8 text-[12px] text-brass">
          {assessment.blockingReasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}

      {/* Quote submission form (Open RFQ before deadline) */}
      {record.status === "open" && (
        <div className="mt-4 rounded-xl border border-line bg-paper/60 p-4">
          <div className="flex flex-wrap items-end gap-3">
            <Field
              label={`Your confidential quote (${TOKEN_SYMBOL})`}
              htmlFor={quoteInputId}
              error={inputErr}
              hint={
                myState?.quoted
                  ? "Submitting again replaces your bid with a fresh FHE handle (reusing a handle reverts on chain)."
                  : "Encrypted locally in your browser before signing (minimum 0.000001). Neither buyer, operator, nor rival suppliers can read it."
              }
              className="min-w-[240px] flex-1"
            >
              <input
                id={quoteInputId}
                inputMode="decimal"
                aria-invalid={Boolean(inputErr)}
                aria-describedby={inputErr ? `${quoteInputId}-error` : `${quoteInputId}-hint`}
                value={quoteInput}
                onChange={(e) => setQuoteInput(e.target.value)}
                disabled={!canSubmit || runner.busy}
                className={cx(inputClass, "font-mono")}
              />
            </Field>
            <Button
              variant="seal"
              busy={activeAction === "quote"}
              disabled={
                !canSubmit ||
                runner.busy ||
                !quoteInput.trim() ||
                Boolean(inputErr) ||
                fheState.phase === "loading" ||
                fheState.phase === "warming"
              }
              onClick={handleSubmitQuote}
            >
              {fheState.phase === "loading" || fheState.phase === "warming"
                ? "Warming up FHE…"
                : myState?.quoted
                  ? "Encrypt & replace quote"
                  : "Encrypt & submit quote"}
            </Button>
            {myState?.quoted && (
              <Button variant="outline" size="sm" busy={activeAction === "decrypt_quote"} disabled={runner.busy} onClick={handleDecryptOwnQuote}>
                Decrypt my quote
              </Button>
            )}
          </div>
          {visibleOwnQuote !== null && (
            <p className="mt-2 text-[12.5px] text-ink">
              Your decrypted quote (StipendRFQ context):{" "}
              <strong className="font-mono tabular">
                {formatToken(visibleOwnQuote)} {TOKEN_SYMBOL}
              </strong>
            </p>
          )}
          {!canSubmit && <p className="mt-2 text-[12px] text-brass">{closedQuoteReason()}</p>}
        </div>
      )}

      {/* Post-settlement payout verification & gated delivery */}
      {record.status === "settled" && (
        <div className="mt-4 rounded-xl border border-line bg-paper/60 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <p className="flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.14em] text-seal">
                  <SealGlyph className="size-3.5" /> Seller-only payout verification ({TOKEN_SYMBOL} context)
                </p>
                <Badge tone={sellerDeliveryBadge.tone} data-testid={`seller-delivery-status-${record.rfqId.toString()}`}>
                  {sellerDeliveryBadge.label}
                </Badge>
              </div>
              <p className="mt-1 text-[12.5px] text-ink-2">
                Decrypt your own payout handle before delivering. Rival quotes, owner caps, and winner flags remain inaccessible.
              </p>
            </div>
            {myState?.quoted ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" busy={activeAction === "decrypt_quote"} disabled={runner.busy} onClick={handleDecryptOwnQuote}>
                  Decrypt my quote
                </Button>
                <Button variant="ink" size="sm" busy={activeAction === "verify_payout"} disabled={runner.busy} onClick={handleVerifyPayout}>
                  {payoutVerification ? "Re-verify my payout" : "Decrypt my payout"}
                </Button>
              </div>
            ) : (
              <Badge tone="neutral">Did not quote</Badge>
            )}
          </div>

          {visibleOwnQuote !== null && (
            <p className="mt-2 text-[12.5px] text-ink">
              Your submitted quote (StipendRFQ context):{" "}
              <strong className="font-mono tabular">
                {formatToken(visibleOwnQuote)} {TOKEN_SYMBOL}
              </strong>
            </p>
          )}

          <div className="mt-3 rounded-lg border border-line bg-card p-3.5">
            {!myState?.quoted ? (
              <p className="text-[12.5px] text-muted">
                No quote submitted for this RFQ — no confidential transfer was sent to this wallet. Do not deliver.
              </p>
            ) : !payoutVerification ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[12.5px] text-muted">Encrypted payout handle:</span>
                <SealedValue
                  handle={myState.payoutHandle !== zeroHash ? myState.payoutHandle : zeroHash}
                  state={activeAction === "verify_payout" ? "decrypting" : "sealed"}
                  size="sm"
                />
              </div>
            ) : payoutVerification.deliveryAuthorized ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Badge tone="moss">Payment verified · Delivery authorized</Badge>
                  <span className="font-mono text-lg font-semibold text-moss tabular">
                    +{formatToken(payoutVerification.payout)} {TOKEN_SYMBOL}
                  </span>
                </div>
                <p className="text-[12.5px] text-ink-2">{payoutVerification.disclosure}</p>

                {sellerDelivered ? (
                  <div
                    className="space-y-2 rounded-lg border border-moss/30 bg-moss-wash px-3.5 py-3 text-[12.5px] text-ink"
                    data-testid={`seller-delivered-receipt-${record.rfqId.toString()}`}
                  >
                    <p className="font-medium text-moss">
                      Service delivered to the authenticated buyer delivery channel for RFQ #{record.rfqId.toString()}.
                    </p>
                    {deliveredReceipt && (
                      <dl className="grid gap-1.5 font-mono text-[11.5px] text-ink-2 sm:grid-cols-2">
                        <div>
                          <dt className="text-muted">Delivery ID</dt>
                          <dd>{deliveredReceipt.deliveryId}</dd>
                        </div>
                        <div>
                          <dt className="text-muted">Report hash</dt>
                          <dd title={deliveredReceipt.reportHash}>{shortHex(deliveredReceipt.reportHash, 10, 8)}</dd>
                        </div>
                        <div>
                          <dt className="text-muted">Delivered at (UTC)</dt>
                          <dd>{deliveredReceipt.deliveredAt}</dd>
                        </div>
                        <div>
                          <dt className="text-muted">Settlement tx</dt>
                          <dd>{deliveredReceipt.settlementTxHash ? <TxLink hash={deliveredReceipt.settlementTxHash} /> : "Recorded on chain"}</dd>
                        </div>
                      </dl>
                    )}
                    <p className="text-[11.5px] text-muted">
                      Privacy boundary: only the on-chain owner or authorized operator can retrieve this report via EIP-712 authentication.
                      Plaintext payout amount was never transmitted to the server.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2.5 border-t border-line pt-3">
                    <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted">
                      Submit purchased report to buyer (EIP-712 authenticated)
                    </p>
                    <input
                      aria-label="Report title"
                      maxLength={140}
                      value={reportTitle}
                      onChange={(e) => setReportTitle(e.target.value)}
                      className={inputClass}
                    />
                    <textarea
                      aria-label="Report summary"
                      rows={2}
                      maxLength={1500}
                      value={reportSummary}
                      onChange={(e) => setReportSummary(e.target.value)}
                      className="w-full rounded-lg border border-line-2 bg-white p-2.5 text-sm text-ink focus:border-ink focus:outline-none focus-visible:outline-2 focus-visible:outline-seal"
                    />
                    <textarea
                      aria-label="Key findings (one per line)"
                      rows={2}
                      maxLength={2000}
                      value={reportFindingsText}
                      onChange={(e) => setReportFindingsText(e.target.value)}
                      placeholder="Optional findings (one per line, plain text only)"
                      className="w-full rounded-lg border border-line-2 bg-white p-2.5 text-sm text-ink focus:border-ink focus:outline-none focus-visible:outline-2 focus-visible:outline-seal"
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="ink"
                        size="sm"
                        busy={activeAction === "deliver"}
                        disabled={runner.busy}
                        onClick={handleDeliverReport}
                        data-testid={`seller-deliver-btn-${record.rfqId.toString()}`}
                      >
                        {deliveryErrKind === "retryable" ? "Retry delivery submission" : "Sign & deliver report to buyer"}
                      </Button>
                      <span className="text-[11.5px] text-muted">Zero gas · EIP-712 signature bound to payoutHandle</span>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Badge tone="seal">0.00 payout · DO NOT deliver</Badge>
                  <span className="font-mono text-base font-semibold text-seal-ink tabular">0.00 {TOKEN_SYMBOL}</span>
                </div>
                <p className="text-[12.5px] text-ink-2">{payoutVerification.disclosure}</p>
                <p className="text-[12px] text-muted">
                  Inference limit: a 0 payout tells you that you were not paid, but does NOT tell you whether a competitor quoted lower, the
                  winning price breached the owner&apos;s encrypted cap, or the encrypted tripwire locked the period.
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {lastTxHash && (
        <p className="mt-3 text-[12.5px] text-muted">
          Latest transaction: <TxLink hash={lastTxHash} />
        </p>
      )}
      <RunSteps steps={runner.steps} error={actionError ?? runner.error} />
    </Card>
  );
}
