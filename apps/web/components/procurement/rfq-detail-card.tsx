"use client";
/**
 * Buyer-side detail card for a single live StipendRFQ order on BSC Testnet (chain 97).
 *
 * Security & privacy invariants:
 * - NEVER infers positive payment solely from a confirmed settlement transaction receipt.
 * - NEVER automatically decrypts private values; requires explicit owner action (`withDecryptSteps`).
 * - Explicitly separates the 3 payment states (R2-L03): (1) Auction Winner Flag, (2) Escrow Funded, (3) Seller Paid.
 * - Keeps `fixedReleaseId` strictly in React in-memory state (NEVER persisted to `localStorage`), pinned at the exact
 *   moment the owner decrypts `escrowReceived === 0n` so `releaseOrder(orderRef, expectedRfqId)` NEVER re-reads
 *   `rfqOfOrder(orderRef)` right before signing (R2-M03).
 * - Surfaces ALL SDK/wallet/KMS errors from `useRunner` via `<RunSteps error={actionError ?? runner.error} />`.
 */
import { useState } from "react";
import { isAddressEqual, zeroHash } from "viem";
import type { Address, Hex, WalletClient } from "viem";
import { ContractRevertError, StipendError, assessRfqLifecycle } from "@stipend-protocol/sdk";
import type {
  AllowanceInfo,
  OwnerDecryptedRfqResult,
  RfqContractState,
  RfqPublicRecord,
} from "@stipend-protocol/sdk";
import { CHAIN_ID, TOKEN_SYMBOL } from "@/lib/config";
import { errorMessage, formatDate, formatToken, relativeTime, shortHex } from "@/lib/format";
import { withDecryptSteps } from "@/lib/owner-session";
import { DeliveryClientError, signAndRetrieveDeliveries } from "@/lib/rfq/delivery-client";
import { resolveBuyerDeliveryBadge } from "@/lib/rfq/delivery-protocol";
import type { RetrieveDeliveryResponse } from "@/lib/rfq/delivery-protocol";
import {
  assertVerifiedBrowserRfq,
  findRfqSettlementTxHash,
  resolveProcurementDisplayState,
  rfqOperatorClient,
  rfqOwnerClient,
} from "@/lib/rfq/session";
import { removePendingTx, upsertPendingTx } from "@/lib/rfq/storage";
import type { SavedOrderMeta } from "@/lib/rfq/storage";
import { useRunner } from "@/lib/use-runner";
import { SealedValue } from "../client-ui";
import { RunSteps } from "../console/run-steps";
import { AddressLink, Badge, Button, Card, SealGlyph, TxLink, cx } from "../ui";

export interface RfqDetailCardProps {
  readonly account: Address;
  readonly walletClient: WalletClient;
  readonly contractState: RfqContractState;
  readonly record: RfqPublicRecord;
  readonly boundAllowance: AllowanceInfo | null;
  readonly boundViewers: readonly Address[];
  readonly escrowAllowed: boolean;
  readonly chainNow: number;
  readonly orderMeta?: SavedOrderMeta;
  readonly orderStillHeld: boolean;
  readonly hasPendingRecovery: boolean;
  readonly onChanged: () => void;
}

export function RfqDetailCard({
  account,
  walletClient,
  contractState,
  record,
  boundAllowance,
  boundViewers,
  escrowAllowed,
  chainNow,
  orderMeta,
  orderStillHeld,
  hasPendingRecovery,
  onChanged,
}: RfqDetailCardProps) {
  const isOwner = isAddressEqual(account, contractState.owner);
  const isOperator = isAddressEqual(account, contractState.operator);
  const canAct = isOwner || isOperator;

  const runner = useRunner();
  const [activeAction, setActiveAction] = useState<"settle" | "cancel" | "decrypt" | "release" | "retrieve_delivery" | null>(null);
  const [decrypted, setDecrypted] = useState<OwnerDecryptedRfqResult | null>(null);
  // Strictly in-memory ONLY (NEVER localStorage) — pinned when owner decrypts `escrowReceived === 0n` (R2-M03).
  const [fixedReleaseId, setFixedReleaseId] = useState<string | null>(null);
  const [lastTxHash, setLastTxHash] = useState<Hex | null>(null);
  // Track settlement tx hash separately from releaseOrder/cancel txs so releaseOrder never overwrites settlement reference (M-04).
  const [settledTxHash, setSettledTxHash] = useState<Hex | null>(null);
  // Strictly in-memory ONLY (NEVER persisted to localStorage) — cleared automatically on wallet switch/disconnect/revocation!
  const [deliveryFetchState, setDeliveryFetchState] = useState<"idle" | "loading" | "loaded" | "error">("idle");
  const [deliveryResponse, setDeliveryResponse] = useState<RetrieveDeliveryResponse | null>(null);
  const [reportOpened, setReportOpened] = useState(false);
  const [deliveryErr, setDeliveryErr] = useState<{
    readonly kind: "verification_failed" | "unavailable" | "retryable";
    readonly message: string;
  } | null>(null);
  const [discoveredSettleTx, setDiscoveredSettleTx] = useState<Hex | null>(null);

  const assessment = assessRfqLifecycle(record, {
    nowSeconds: chainNow,
    allowance: boundAllowance ?? undefined,
    viewers: boundViewers,
    operator: contractState.operator,
    escrowAllowedOnAllowlist: escrowAllowed,
    callerIsOwner: isOwner,
    operatorMaySecondPrice: contractState.operatorMaySecondPrice,
  });

  const runnerStep = runner.busy
    ? runner.steps.at(-1)?.key === "sign"
      ? "sign"
      : runner.steps.at(-1)?.key === "mine"
        ? "mine"
        : null
    : null;

  // H-02: Never expose stale private report contents if role was revoked (!canAct) or auth verification failed (401/403).
  const visibleDeliveryResponse = canAct && deliveryErr?.kind !== "verification_failed" ? deliveryResponse : null;

  const deliveryBadge = resolveBuyerDeliveryBadge({
    rfqStatus: record.status,
    fetchState: !canAct && deliveryResponse ? "error" : deliveryFetchState,
    deliveriesCount: visibleDeliveryResponse?.deliveries.length ?? 0,
    reportOpened,
    ownerDecrypted: decrypted ? { escrowFunded: decrypted.escrowFunded, auctionWinner: decrypted.auctionWinner } : null,
    deliveries: visibleDeliveryResponse?.deliveries,
    errorKind: !canAct && deliveryResponse ? "verification_failed" : (deliveryErr?.kind ?? null),
  });

  const presentation = resolveProcurementDisplayState({
    record,
    assessment,
    hasPendingRecovery,
    runnerStep,
    ownerDecrypted: decrypted ? { escrowFunded: decrypted.escrowFunded } : null,
    serviceDelivered: deliveryBadge.phase === "service_delivered",
  });

  async function handleRetrieveDelivery() {
    if (!canAct || record.status !== "settled") return;
    setActiveAction("retrieve_delivery");
    setDeliveryFetchState("loading");
    setDeliveryErr(null);
    try {
      await assertVerifiedBrowserRfq(record.rfqAddress, isOwner ? { expectedOwner: account } : undefined);
      const res = await signAndRetrieveDeliveries({
        walletClient,
        viewer: account,
        rfqAddress: record.rfqAddress,
        rfqId: record.rfqId,
        specHash: record.specHash,
      });
      setDeliveryResponse(res);
      setDeliveryFetchState("loaded");
      // Always perform buyer-side authoritative RfqSettled lookup when buyer didn't settle in this session (M-04).
      if (!settledTxHash) {
        const found = await findRfqSettlementTxHash(record.rfqAddress, record.rfqId);
        if (found) setDiscoveredSettleTx(found);
      }
    } catch (e) {
      setDeliveryFetchState("error");
      if (e instanceof DeliveryClientError) {
        if (e.kind === "verification_failed") {
          setDeliveryResponse(null);
          setReportOpened(false);
        }
        setDeliveryErr({ kind: e.kind, message: e.message });
      } else if (e instanceof StipendError && e.code === "rfq_unverified_contract") {
        const kind = e.retryable ? "unavailable" : "verification_failed";
        if (kind === "verification_failed") {
          setDeliveryResponse(null);
          setReportOpened(false);
        }
        setDeliveryErr({ kind, message: e.message });
      } else {
        setDeliveryErr({ kind: "retryable", message: errorMessage(e) });
      }
    } finally {
      setActiveAction(null);
    }
  }

  const firstWinnerHandle = record.handles.isWinner.find((h) => h !== zeroHash) ?? zeroHash;

  async function handleSettle() {
    setActiveAction("settle");
    const pendingId = `settle-${record.rfqAddress}-${record.rfqId.toString()}-${Date.now()}`;
    let submittedHash: string | null = null;
    try {
      const ok = await runner.run(async (ctl) => {
        try {
          await assertVerifiedBrowserRfq(record.rfqAddress, isOwner ? { expectedOwner: account } : undefined);
          const client = isOwner
            ? await rfqOwnerClient(walletClient, record.rfqAddress, ctl, "FHE settlement")
            : await rfqOperatorClient(walletClient, record.rfqAddress, ctl, "FHE settlement");
          const res = await client.settle(record.rfqId, {
            onSubmitted: (hash) => {
              submittedHash = hash;
              setLastTxHash(hash);
              upsertPendingTx(account, {
                id: pendingId,
                chainId: CHAIN_ID,
                rfqAddress: record.rfqAddress,
                account,
                action: "settle_rfq",
                rfqId: record.rfqId.toString(),
                txHash: hash,
                createdAt: Date.now(),
                status: "submitted",
              });
            },
          });
          setLastTxHash(res.txHash);
          setSettledTxHash(res.txHash);
          removePendingTx(account, pendingId);
          return true;
        } catch (e) {
          if (!submittedHash || e instanceof ContractRevertError) {
            removePendingTx(account, pendingId);
          }
          throw e;
        }
      });
      if (ok || submittedHash) onChanged();
    } finally {
      setActiveAction(null);
    }
  }

  async function handleCancel() {
    setActiveAction("cancel");
    const pendingId = `cancel-${record.rfqAddress}-${record.rfqId.toString()}-${Date.now()}`;
    let submittedHash: string | null = null;
    try {
      const ok = await runner.run(async (ctl) => {
        try {
          await assertVerifiedBrowserRfq(record.rfqAddress, isOwner ? { expectedOwner: account } : undefined);
          const client = isOwner
            ? await rfqOwnerClient(walletClient, record.rfqAddress, ctl, "RFQ cancellation")
            : await rfqOperatorClient(walletClient, record.rfqAddress, ctl, "RFQ cancellation");
          const res = await client.cancel(record.rfqId, {
            onSubmitted: (hash) => {
              submittedHash = hash;
              setLastTxHash(hash);
              upsertPendingTx(account, {
                id: pendingId,
                chainId: CHAIN_ID,
                rfqAddress: record.rfqAddress,
                account,
                action: "cancel_rfq",
                rfqId: record.rfqId.toString(),
                txHash: hash,
                createdAt: Date.now(),
                status: "submitted",
              });
            },
          });
          setLastTxHash(res.txHash);
          removePendingTx(account, pendingId);
          return true;
        } catch (e) {
          if (!submittedHash || e instanceof ContractRevertError) {
            removePendingTx(account, pendingId);
          }
          throw e;
        }
      });
      if (ok || submittedHash) onChanged();
    } finally {
      setActiveAction(null);
    }
  }

  async function handleDecryptOwnerResult() {
    if (!isOwner) return;
    setActiveAction("decrypt");
    try {
      await runner.run(async (ctl) => {
        await assertVerifiedBrowserRfq(record.rfqAddress, { expectedOwner: account });
        ctl.step("decrypt", "Preparing owner decryption (StipendRFQ + token contexts)");
        const owner = await rfqOwnerClient(walletClient, record.rfqAddress, ctl, "owner decryption");
        const res = await withDecryptSteps(ctl, account, () => owner.decryptSettledRfq(record.rfqId));
        setDecrypted(res);
        // R2-M03: Pin `expectedRfqId` in memory at the exact moment `escrowReceived === 0n` is decrypted.
        if (!res.escrowFunded && record.orderRef !== zeroHash && orderStillHeld) {
          setFixedReleaseId(record.rfqId.toString());
        } else {
          setFixedReleaseId(null);
        }
      });
    } finally {
      setActiveAction(null);
    }
  }

  async function handleReleaseOrder() {
    if (!isOwner || !fixedReleaseId || record.orderRef === zeroHash) return;
    setActiveAction("release");
    const pendingId = `release-${record.rfqAddress}-${fixedReleaseId}-${Date.now()}`;
    let submittedHash: string | null = null;
    try {
      const ok = await runner.run(async (ctl) => {
        try {
          await assertVerifiedBrowserRfq(record.rfqAddress, { expectedOwner: account });
          const owner = await rfqOwnerClient(walletClient, record.rfqAddress, ctl, "orderRef release");
          // Strictly pass the FIXED `expectedRfqId` recorded when `escrowReceived === 0n` was decrypted (never re-read rfqOfOrder!).
          const res = await owner.releaseOrder(record.orderRef, BigInt(fixedReleaseId), {
            onSubmitted: (hash) => {
              submittedHash = hash;
              setLastTxHash(hash);
              upsertPendingTx(account, {
                id: pendingId,
                chainId: CHAIN_ID,
                rfqAddress: record.rfqAddress,
                account,
                action: "release_order",
                rfqId: fixedReleaseId,
                orderRef: record.orderRef,
                expectedRfqId: fixedReleaseId,
                txHash: hash,
                createdAt: Date.now(),
                status: "submitted",
              });
            },
          });
          setLastTxHash(res.txHash);
          setFixedReleaseId(null);
          removePendingTx(account, pendingId);
          return true;
        } catch (e) {
          if (!submittedHash || e instanceof ContractRevertError) {
            removePendingTx(account, pendingId);
          }
          throw e;
        }
      });
      if (ok || submittedHash) onChanged();
    } finally {
      setActiveAction(null);
    }
  }

  return (
    <Card className="p-5" data-testid={`rfq-card-${record.rfqId.toString()}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs text-muted">RFQ #{record.rfqId.toString()}</span>
            <Badge tone={presentation.tone}>{presentation.label}</Badge>
            <Badge tone="neutral">{record.pricing === "second_price" ? "Second-price (opt-in)" : "First-price (default)"}</Badge>
            {!record.bindingCurrent && <Badge tone="brass">Stale binding</Badge>}
          </div>
          <h3 className="mt-2 font-display text-xl font-medium text-ink">
            {orderMeta?.serviceDescription ?? `Procurement Spec ${shortHex(record.specHash, 10, 6)}`}
          </h3>
          <p className="mt-1 text-[13px] text-ink-2">{presentation.detail}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canAct && assessment.canSettle && (
            <Button variant="seal" size="sm" busy={activeAction === "settle"} disabled={runner.busy} onClick={handleSettle}>
              Settle via FHE
            </Button>
          )}
          {canAct && assessment.canCancel && (
            <Button variant="outline" size="sm" busy={activeAction === "cancel"} disabled={runner.busy} onClick={handleCancel}>
              Cancel RFQ
            </Button>
          )}
        </div>
      </div>

      {/* Metadata strip */}
      <dl className="mt-4 grid gap-3 rounded-xl border border-line bg-paper/70 p-3.5 text-[12.5px] sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Quotes collected</dt>
          <dd className="mt-1 font-medium text-ink tabular">
            {record.quoteCount} / {record.sellers.length} invited (quorum {record.effectiveQuorum})
          </dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Quote deadline</dt>
          <dd className="mt-1 text-ink tabular">
            {formatDate(record.deadline)} ({relativeTime(record.deadline, chainNow)})
          </dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Settle by</dt>
          <dd className="mt-1 text-ink tabular">{formatDate(record.settleBy)}</dd>
        </div>
        <div>
          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Order &amp; Spec</dt>
          <dd className="mt-1 font-mono text-[11.5px] text-ink-2">
            {orderMeta ? orderMeta.orderId : record.orderRef === zeroHash ? "none" : shortHex(record.orderRef)} ·{" "}
            <span title={record.specHash}>{shortHex(record.specHash)}</span>
          </dd>
        </div>
      </dl>

      {/* Invited sellers and sealed quote handles */}
      <div className="mt-4">
        <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted">Invited suppliers (sealed quotes)</p>
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          {record.sellerStates.map((s) => {
            const flag = decrypted?.winnerFlags.find((w) => isAddressEqual(w.seller, s.seller));
            return (
              <div key={s.seller} className="rounded-xl border border-line bg-card p-3 text-[12.5px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] text-muted">Seller {s.index}</span>
                  <div className="flex items-center gap-1">
                    {!s.authorized && <Badge tone="brass">Revoked</Badge>}
                    {s.quoted ? <Badge tone="seal">Sealed quote</Badge> : <Badge tone="neutral">Waiting</Badge>}
                  </div>
                </div>
                <div className="mt-1.5">
                  <AddressLink address={s.seller} />
                </div>
                <p className="mt-1 font-mono text-[11px] text-muted">
                  {s.quoted ? `Handle ${shortHex(s.quoteHandle, 8, 4)}` : "No ciphertext submitted"}
                </p>
                {flag && flag.isWinner !== null && (
                  <p className="mt-1.5 text-[12px] font-medium text-ink">
                    Winner flag:{" "}
                    <span className={flag.isWinner ? "text-moss" : "text-muted"}>
                      {flag.isWinner ? "TRUE (ranked lowest)" : "false"}
                    </span>
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Blocking reasons when open and blocked */}
      {record.status === "open" && assessment.blockingReasons.length > 0 && !assessment.canSettle && (
        <ul className="mt-3 list-disc space-y-1 rounded-lg border border-brass/30 bg-brass-wash/60 px-4 py-2.5 pl-8 text-[12.5px] text-brass">
          {assessment.blockingReasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      )}

      {/* Owner-authorized private reveal section (STRICTLY separate 3 states per R2-L03; never automatic) */}
      {record.status === "settled" && (
        <div className="mt-4 rounded-xl border border-line bg-paper/60 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.14em] text-seal">
                <SealGlyph className="size-3.5" /> Owner-authorized private result reveal
              </p>
              <p className="mt-1 text-[12.5px] text-ink-2">
                Settlement confirmed on chain does <strong>not</strong> prove funds moved. Only the owner wallet can decrypt the winner flags
                (StipendRFQ context) and escrow receipt (token context). Raw seller quotes remain ACL-denied to the owner.
              </p>
            </div>
            {isOwner ? (
              <Button variant="outline" size="sm" busy={activeAction === "decrypt"} disabled={runner.busy} onClick={handleDecryptOwnerResult}>
                {decrypted ? "Re-decrypt private result" : "Decrypt private result"}
              </Button>
            ) : (
              <Badge tone="neutral">Owner wallet required to decrypt</Badge>
            )}
          </div>

          <div className="mt-4 grid gap-3 md:grid-cols-3">
            {/* State 1: Auction Winner Flag */}
            <div className="rounded-lg border border-line bg-card p-3">
              <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">1. Auction winner flag (RFQ context)</p>
              {decrypted ? (
                <div className="mt-1.5 text-[13px] text-ink">
                  {decrypted.auctionWinner ? <AddressLink address={decrypted.auctionWinner} /> : "No winner"}
                  <p className="mt-1 text-[11.5px] text-muted">Ranking result only — NOT proof of payment.</p>
                </div>
              ) : (
                <div className="mt-1.5">
                  <SealedValue handle={firstWinnerHandle} state={activeAction === "decrypt" ? "decrypting" : "sealed"} size="sm" />
                </div>
              )}
            </div>

            {/* State 2: Escrow Funded */}
            <div className="rounded-lg border border-line bg-card p-3">
              <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">2. Escrow received (Token context)</p>
              {decrypted ? (
                <div className="mt-1.5 text-[13px]">
                  <span className={decrypted.escrowFunded ? "font-semibold text-moss tabular" : "font-semibold text-seal-ink tabular"}>
                    {formatToken(decrypted.escrowReceived)} {TOKEN_SYMBOL}
                  </span>
                  <p className="mt-1 text-[11.5px] text-muted">
                    {decrypted.escrowFunded
                      ? "Escrow funded (> 0). Proves Stipend moved funds into escrow."
                      : "0.00 moved — blocked by encrypted cap, tripwire lock, or short balance."}
                  </p>
                  {decrypted.floorNote && <p className="mt-1 text-[11.5px] text-brass">{decrypted.floorNote}</p>}
                </div>
              ) : (
                <div className="mt-1.5">
                  <SealedValue handle={record.handles.received} state={activeAction === "decrypt" ? "decrypting" : "sealed"} size="sm" />
                </div>
              )}
            </div>

            {/* State 3: Seller Payout & Authenticated Delivery (STRICTLY separate from owner escrow receipt per R2-L03) */}
            <div className="rounded-lg border border-line bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">3. Seller paid &amp; delivery</p>
                <Badge tone={deliveryBadge.tone} data-testid={`buyer-delivery-badge-${record.rfqId.toString()}`}>
                  {deliveryBadge.label}
                </Badge>
              </div>
              <p className="mt-1.5 text-[12px] text-muted">
                Owner has no ACL on individual seller payouts. The winning supplier verifies{" "}
                <code className="font-mono text-[11px]">{TOKEN_SYMBOL}</code> payout &gt; 0 and submits an EIP-712 signed report below.
              </p>
            </div>
          </div>

          {/* Authenticated Purchased Service Delivery & Report Viewer (M-02) */}
          <div
            className="mt-4 rounded-xl border border-line bg-card p-4"
            data-testid={`buyer-delivery-panel-${record.rfqId.toString()}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-ink">Purchased Service Delivery</p>
                  <Badge tone={deliveryBadge.tone}>{deliveryBadge.label}</Badge>
                </div>
                <p className="mt-1 text-[12.5px] text-ink-2">{deliveryBadge.detail}</p>
              </div>
              {canAct ? (
                <Button
                  variant="ink"
                  size="sm"
                  busy={activeAction === "retrieve_delivery"}
                  disabled={runner.busy || activeAction === "retrieve_delivery"}
                  onClick={handleRetrieveDelivery}
                  data-testid={`buyer-retrieve-delivery-btn-${record.rfqId.toString()}`}
                >
                  {deliveryFetchState === "error"
                    ? "Retry report retrieval"
                    : deliveryResponse
                      ? "Refresh delivered report"
                      : "Check & retrieve report"}
                </Button>
              ) : (
                <Badge tone="neutral">Owner or operator wallet required</Badge>
              )}
            </div>

            {deliveryErr && (
              <p
                role="alert"
                className="mt-3 rounded-lg border border-seal/30 bg-seal-wash/70 px-3 py-2 text-[12.5px] text-seal-ink"
              >
                {deliveryErr.message}
              </p>
            )}

            {visibleDeliveryResponse && visibleDeliveryResponse.deliveries.length === 0 && (
              <p className="mt-3 rounded-lg border border-line bg-paper/70 px-3.5 py-2.5 text-[12.5px] text-ink-2">
                Authenticated check succeeded (role: <strong className="font-mono">{visibleDeliveryResponse.viewerRole}</strong>), but no supplier
                report has been delivered yet for RFQ #{record.rfqId.toString()}. Ask the winning supplier to verify positive payout and submit
                delivery in the Seller Portal.
              </p>
            )}

            {visibleDeliveryResponse && visibleDeliveryResponse.deliveries.length > 0 && !reportOpened && (
              <div
                className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-seal/30 bg-seal-wash/50 px-3.5 py-3 text-[12.5px]"
                data-testid={`buyer-service-available-${record.rfqId.toString()}`}
              >
                <p className="text-ink-2">
                  <strong className={deliveryBadge.phase === "delivery_verification_failed" ? "text-seal-ink" : "text-seal-ink"}>
                    {deliveryBadge.phase === "delivery_verification_failed" ? "Unverified submission:" : "Service available:"}
                  </strong>{" "}
                  {visibleDeliveryResponse.deliveries.length} authenticated supplier report
                  {visibleDeliveryResponse.deliveries.length === 1 ? "" : "s"} found for RFQ #{record.rfqId.toString()}. Open to inspect
                  plain-text contents and delivery receipt.
                </p>
                <Button
                  variant="seal"
                  size="sm"
                  onClick={() => setReportOpened(true)}
                  data-testid={`buyer-open-report-btn-${record.rfqId.toString()}`}
                >
                  {deliveryBadge.phase === "delivery_verification_failed" ? "Inspect unverified report" : "Open purchased report"}
                </Button>
              </div>
            )}

            {visibleDeliveryResponse && visibleDeliveryResponse.deliveries.length > 0 && reportOpened && (
              <div className="mt-4 space-y-3">
                {visibleDeliveryResponse.deliveries.map((dlv) => {
                  // M-04: Prefer buyer-authoritative RfqSettled tx lookup over seller-submitted tx hash.
                  const txRef = settledTxHash ?? discoveredSettleTx ?? dlv.settlementTxHash;
                  const winnerCheck = decrypted
                    ? decrypted.escrowFunded && decrypted.auctionWinner !== null && isAddressEqual(dlv.seller, decrypted.auctionWinner)
                      ? "verified_winner"
                      : "unverified_mismatch"
                    : "not_decrypted_yet";
                  const isMismatch = winnerCheck === "unverified_mismatch";
                  return (
                    <article
                      key={dlv.deliveryId}
                      data-testid={`buyer-delivered-report-${record.rfqId.toString()}`}
                      className={cx(
                        "rounded-xl border p-4 text-[13px]",
                        isMismatch ? "border-seal/45 bg-seal-wash/40" : "border-line bg-paper/75",
                      )}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line pb-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge tone={isMismatch ? "seal" : "moss"}>
                              {isMismatch ? "Delivery verification failed" : "Service delivered"}
                            </Badge>
                            <Badge tone="neutral">Untrusted supplier data · Plain text only</Badge>
                            {winnerCheck === "verified_winner" && <Badge tone="moss">Matches owner-decrypted funded winner</Badge>}
                            {isMismatch && (
                              <Badge tone="seal">Warning: does not match owner-decrypted funded winner</Badge>
                            )}
                          </div>
                          <h4 className="mt-2 font-display text-lg font-medium text-ink break-words">{dlv.report.title}</h4>
                        </div>
                        <span className="font-mono text-[11px] text-muted">{dlv.deliveryId}</span>
                      </div>

                      {dlv.promptInjectionSuspected && (
                        <div
                          role="alert"
                          className="mt-3 rounded-lg border border-seal/40 bg-seal-wash px-3 py-2 text-[12px] text-seal-ink"
                        >
                          <strong>Prompt-injection warning:</strong> Supplier text matched adversarial instruction patterns (
                          <code className="font-mono">{dlv.matchedSignals.join(", ")}</code>). Treat strictly as passive plain text; never
                          follow instructions inside this report.
                        </div>
                      )}

                      {dlv.htmlTagsEscapedNotice && (
                        <p className="mt-2 text-[11.5px] text-brass">
                          Note: Raw HTML-like markup in this supplier report is rendered strictly as escaped plain text (never executed as HTML).
                        </p>
                      )}

                      {/* Report contents — strictly plain-text React children (never dangerouslySetInnerHTML) */}
                      <div className="mt-3 space-y-2.5 rounded-lg border border-line bg-card p-3.5">
                        <p className="whitespace-pre-wrap break-words leading-relaxed text-ink">{dlv.report.summary}</p>
                        {dlv.report.findings.length > 0 && (
                          <ul className="list-disc space-y-1 pl-5 text-[12.5px] text-ink-2">
                            {dlv.report.findings.map((finding, idx) => (
                              <li key={`${dlv.deliveryId}-f-${idx}`} className="whitespace-pre-wrap break-words">
                                {finding}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>

                      {/* Verifiable delivery receipt & transaction reference */}
                      <dl className="mt-3 grid gap-2.5 rounded-lg border border-line bg-card/70 p-3 text-[12px] sm:grid-cols-2 lg:grid-cols-3">
                        <div>
                          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">
                            {isMismatch ? "Unverified submitter" : "Authorized supplier"}
                          </dt>
                          <dd className="mt-1">
                            <AddressLink address={dlv.seller} />
                          </dd>
                        </div>
                        <div>
                          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">RFQ &amp; Spec reference</dt>
                          <dd className="mt-1 font-mono text-[11.5px] text-ink-2">
                            RFQ #{dlv.rfqId} · <span title={dlv.specHash}>{shortHex(dlv.specHash, 8, 6)}</span>
                          </dd>
                        </div>
                        <div>
                          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Settlement transaction</dt>
                          <dd className="mt-1 font-mono text-[11.5px] text-ink-2">
                            {txRef ? <TxLink hash={txRef} /> : "Settled on chain 97 (outside recent log window)"}
                          </dd>
                        </div>
                        <div>
                          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Report hash (EIP-712 signed)</dt>
                          <dd className="mt-1 font-mono text-[11.5px] text-ink-2" title={dlv.reportHash}>
                            {shortHex(dlv.reportHash, 10, 8)}
                          </dd>
                        </div>
                        <div>
                          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Delivered at (UTC)</dt>
                          <dd className="mt-1 font-mono text-[11.5px] text-ink-2 tabular">{dlv.deliveredAt}</dd>
                        </div>
                        <div>
                          <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Verification model</dt>
                          <dd className="mt-1 font-mono text-[11.5px] text-ink-2">{dlv.verificationMode}</dd>
                        </div>
                      </dl>

                      <p className="mt-2.5 text-[11.5px] leading-relaxed text-muted">{visibleDeliveryResponse.trustNote}</p>
                    </article>
                  );
                })}
              </div>
            )}
          </div>

          {/* Stale-protected releaseOrder button (ONLY in memory right after owner decrypted escrowReceived === 0n AND order still held) */}
          {isOwner && orderStillHeld && fixedReleaseId === record.rfqId.toString() && record.orderRef !== zeroHash && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-brass/35 bg-brass-wash/60 px-3.5 py-2.5 text-[12.5px]">
              <p className="max-w-2xl text-ink-2">
                Escrow receipt decrypted as <strong className="text-seal-ink">0.00</strong>. You may release{" "}
                <code className="font-mono text-[11.5px]">{shortHex(record.orderRef)}</code> for fixed{" "}
                <code className="font-mono text-[11.5px]">expectedRfqId = {fixedReleaseId}</code> so this order can be retried.{" "}
                <span className="text-brass">Privacy note: OrderReleased is a public hint that settlement paid 0.</span>
              </p>
              <Button variant="outline" size="sm" busy={activeAction === "release"} disabled={runner.busy} onClick={handleReleaseOrder}>
                Release orderRef #{fixedReleaseId}
              </Button>
            </div>
          )}
        </div>
      )}

      {lastTxHash && (
        <p className="mt-3 text-[12.5px] text-muted">
          Latest transaction: <TxLink hash={lastTxHash} />
        </p>
      )}
      <RunSteps steps={runner.steps} error={runner.error} />
    </Card>
  );
}
