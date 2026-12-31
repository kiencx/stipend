"use client";
/**
 * Stipend V4 Buyer Procurement Dashboard (`/procurement`).
 *
 * Clearly distinguishes:
 * 1. Verified BSC Testnet Evidence Replay (no wallet needed; real Dec 20, 2026 transactions & disclosed test values).
 * 2. Live Interactive Procurement on BSC Testnet (chain 97): inspect reference deployment (read-only unless owner)
 *    OR deploy your own dedicated StipendRFQ contract, set/clear the AI operator, bind an encrypted Stipend allowance,
 *    approve/revoke up to 3 sellers, configure quorum & policy, select 2–3 suppliers in tie-priority order, open sealed
 *    RFQs (first-price default; second-price explicit owner choice), settle via FHE, recover interrupted transactions
 *    across browser refresh, and perform owner-authorized private result decryption.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { parseEventLogs, getAddress, isAddress, isAddressEqual, zeroAddress } from "viem";
import type { Address, WalletClient } from "viem";
import { useConnection, useWalletClient } from "wagmi";
import {
  ContractRevertError,
  RFQ_MAX_SELLERS,
  RFQ_MIN_SELLERS,
  StipendError,
  assessAllowanceRebindImpact,
  getRfqContractState,
  hashRfqSpec,
  orderRefOf,
  scanActiveRfqsForRebind,
  stipendAbi,
  stipendRfqAbi,
} from "@stipend-protocol/sdk";
import type { PendingRfqTx, RfqPricingMode, TxReceiptRecovery } from "@stipend-protocol/sdk";
import { listAllowances, publicClient } from "@/lib/chain";
import { ADDRESSES, CHAIN_ID, TBNB_FAUCET_URL, TOKEN_SYMBOL } from "@/lib/config";
import { demoAgentAddress, loadDemoAgentKey } from "@/lib/demo-agent";
import { fheStore, forgetAccounts } from "@/lib/fhe-runtime";
import { errorMessage, formatToken, parseTokenInput, shortHex } from "@/lib/format";
import { ownerClient, useRefreshAfterTx } from "@/lib/owner-session";
import { VERIFIED_EVIDENCE } from "@/lib/rfq/evidence";
import { visibleRecoveryCheckpoint, canConfirmRebind, nextAllowanceRecoveryStep, validatePendingRebindConfirmation } from "@/lib/rfq/rebind";
import type { PendingBindAction, PendingRebindConfirmation } from "@/lib/rfq/rebind";
import {
  assertVerifiedBrowserRfq,
  deployOwnRfqContract,
  readRfqDashboardSnapshot,
  recoverBrowserRfqTx,
  resolveVerificationBadge,
  rfqOperatorClient,
  rfqOwnerClient,
} from "@/lib/rfq/session";
import {
  clearAllowanceCheckpoint,
  forgetRfqAddress,
  loadAllowanceCheckpoint,
  loadOrderMeta,
  loadPendingTxs,
  pendingCreate,
  loadSavedRfqAddresses,
  rememberRfqAddress,
  removePendingTx,
  saveAllowanceCheckpoint,
  saveOrderMeta,
  upsertPendingTx,
} from "@/lib/rfq/storage";
import type { AllowanceSetupCheckpoint } from "@/lib/rfq/storage";
import { useRunner } from "@/lib/use-runner";
import { reconnectStore } from "@/lib/wallets";
import { useMounted } from "../client-ui";
import { ConnectButton } from "../connect-button";
import { RunSteps } from "../console/run-steps";
import { FheBanner } from "../fhe-status";
import { AddressLink, Badge, Button, Card, ExternalLink, Eyebrow, Field, SealGlyph, TxLink, cx, inputClass } from "../ui";
import { RfqDetailCard } from "./rfq-detail-card";

type DashboardMode = "replay" | "live";

/** Event-handler timestamp helper kept at module scope for React 19 `react-hooks/purity` compliance. */
const currentEpochMs = (): number => Date.now();

const SERVICE_PRESETS = [
  {
    label: "BSC Liquidity & Orderflow Report",
    description: "BSC Market Intelligence Report — DEX depth, whale clustering, and MEV orderflow across top pools.",
  },
  {
    label: "Capital & Stablecoin Credit Flows",
    description: "BSC Market Intelligence Report — Stablecoin velocity, bridge inflows, and lending utilization.",
  },
  {
    label: "Derivatives & LP Yield Risk",
    description: "BSC Market Intelligence Report — Perpetuals funding dispersion, validator fees, and LP risk metrics.",
  },
] as const;

export function BuyerProcurementDashboard({
  visualizationSlot,
}: {
  readonly visualizationSlot?: React.ReactNode;
}) {
  const qc = useQueryClient();
  const mounted = useMounted();
  const { address, chainId, status } = useConnection();
  const { data: walletClient } = useWalletClient({ chainId: CHAIN_ID });
  const reconnectPending = useSyncExternalStore(
    reconnectStore.subscribe,
    reconnectStore.getSnapshot,
    reconnectStore.getServerSnapshot,
  );

  // Default to Verified Evidence Replay so judges can explore in <15s without needing a funded wallet.
  const [mode, setMode] = useState<DashboardMode>("replay");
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

  // Wallet & role switching: drop FHE clients/permits symmetrically while preserving V3's Demo Agent key if present.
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
      {/* Header & Role navigation */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-6">
        <div className="max-w-3xl">
          <Eyebrow>Confidential AI procurement</Eyebrow>
          <h1 className="mt-2 font-display text-3xl font-medium tracking-tight text-ink sm:text-4xl">
            Sealed prices in. The lowest one paid. The budget stays encrypted.
          </h1>
          <p className="mt-3 text-[15px] leading-relaxed text-ink-2">
            An AI agent asks up to three approved suppliers for encrypted prices. The contract pays the lowest one from the owner&apos;s encrypted
            allowance, and the agent never learns the limits or the losing prices.
          </p>
          <p className="mt-3 text-[15px]">
            <Link href="/try" className="font-medium text-seal-ink underline decoration-seal/40 underline-offset-4 hover:decoration-seal">
              Bid in a live auction yourself
            </Link>
            <span className="text-ink-2">: take the third supplier&apos;s seat, no wallet needed.</span>
          </p>
        </div>

        <nav aria-label="Procurement role" className="inline-flex rounded-full border border-line bg-card p-1">
          <Link
            href="/procurement"
            aria-current="page"
            className="rounded-full bg-ink px-3.5 py-1.5 text-[13px] font-medium text-paper"
          >
            Buyer &amp; Owner
          </Link>
          <Link
            href="/procurement/seller"
            className="rounded-full px-3.5 py-1.5 text-[13px] font-medium text-ink-2 hover:text-ink"
          >
            Seller Portal
          </Link>
        </nav>
      </div>

      {/* Explicit Mode Switch: Evidence Replay vs Live Interactive */}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-[var(--radius-card)] border border-line bg-card px-4 py-3">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Dashboard mode">
          <button
            type="button"
            onClick={() => setMode("replay")}
            aria-pressed={mode === "replay"}
            className={cx(
              "rounded-full px-4 py-1.5 text-[13px] font-medium transition-colors",
              mode === "replay" ? "bg-seal text-white" : "bg-paper-2 text-ink-2 hover:text-ink",
            )}
          >
            No wallet
          </button>
          <button
            type="button"
            onClick={() => setMode("live")}
            aria-pressed={mode === "live"}
            className={cx(
              "rounded-full px-4 py-1.5 text-[13px] font-medium transition-colors",
              mode === "live" ? "bg-ink text-paper" : "bg-paper-2 text-ink-2 hover:text-ink",
            )}
          >
            Use my own wallet
          </button>
        </div>
        <p className="text-[12.5px] text-muted">
          {mode === "replay"
            ? "Run a live auction or step through a recorded one."
            : "Real testnet transactions from your wallet, with your own auction contract."}
        </p>
      </div>

      {/* Flagship Visualization Slot (Phase 5) */}
      {visualizationSlot && <div className="mt-6">{visualizationSlot}</div>}

      {mode === "replay" ? (
        <VerifiedEvidenceOverview onSwitchLive={() => setMode("live")} />
      ) : !mounted || status === "reconnecting" || (reconnectPending && status !== "connected") ? (
        <Card className="mt-6 p-8 text-sm text-muted">Looking for your wallet…</Card>
      ) : status !== "connected" || !address ? (
        <Card className="mt-6 grid gap-8 p-8 md:grid-cols-[1.2fr_1fr]">
          <div>
            <Badge tone="ink">Live BSC Testnet · Chain 97</Badge>
            <h2 className="mt-3 font-display text-3xl">Connect a wallet to run live procurement</h2>
            <p className="mt-3 text-[15px] leading-relaxed text-ink-2">
              <code className="font-mono text-[13px]">StipendRFQ.owner</code> is immutable. Any connected wallet can inspect the verified
              reference deployment read-only or deploy its own dedicated <code className="font-mono text-[13px]">StipendRFQ</code> contract
              in one transaction and bind an encrypted Stipend allowance.
            </p>
            <div className="mt-6">
              <ConnectButton size="lg" connectingNote />
            </div>
          </div>
          <ol className="space-y-3 text-[13.5px] text-ink-2">
            <li className="flex items-start gap-2.5">
              <Badge tone="ink" className="shrink-0">1</Badge> Deploy your own owner-bound <code className="font-mono text-[12px]">StipendRFQ</code> (or open a saved one).
            </li>
            <li className="flex items-start gap-2.5">
              <Badge tone="ink" className="shrink-0">2</Badge> Create and bind a dedicated Stipend allowance (<code className="font-mono text-[12px]">agent = rfqAddress</code>) with encrypted caps.
            </li>
            <li className="flex items-start gap-2.5">
              <Badge tone="ink" className="shrink-0">3</Badge> Approve 2–3 supplier wallets, open a sealed auction (RFQ), let suppliers quote in the Seller Portal, settle via FHE, and decrypt your authorized result.
            </li>
            <li className="text-[12.5px] text-muted">
              Need testnet gas? <ExternalLink href={TBNB_FAUCET_URL}>BNB Chain testnet faucet</ExternalLink>.
            </li>
          </ol>
        </Card>
      ) : chainId !== CHAIN_ID ? (
        <Card className="mt-6 flex flex-col items-start gap-4 p-8">
          <h2 className="font-display text-2xl">Switch to BNB Smart Chain testnet (chain 97)</h2>
          <p className="max-w-xl text-sm text-ink-2">Stipend runs on BSC Testnet (chain 97) only. Never use mainnet keys or real assets.</p>
          <ConnectButton size="md" />
        </Card>
      ) : !walletClient ? (
        <Card className="mt-6 p-8 text-sm text-muted">Connecting to your wallet…</Card>
      ) : (
        <LiveBuyerWorkspace key={`${address}:${chainId}`} account={address} chainId={chainId} walletClient={walletClient} />
      )}
    </div>
  );
}

/** Evidence Replay Summary Table & Balance Reconciliation (Zero wallet required). */
function VerifiedEvidenceOverview({ onSwitchLive }: { readonly onSwitchLive: () => void }) {
  /** Folded on a phone, where the table is wider than the screen. */
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-6 space-y-6">
      <Card className="p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="moss">Checked on BSC Testnet</Badge>
              <Badge tone="neutral">{VERIFIED_EVIDENCE.totalUniqueTxs} transactions</Badge>
              <Badge tone="seal">{VERIFIED_EVIDENCE.unauthorizedDecryptionsDenied} reading attempts refused</Badge>
            </div>
            <h2 className="mt-3 font-display text-2xl font-medium text-ink">
              Four recorded auctions, Dec 20, 2026
            </h2>
            <p className="mt-1.5 max-w-3xl text-[14px] leading-relaxed text-ink-2">
              Run on <AddressLink address={VERIFIED_EVIDENCE.addresses.rfq} /> with allowance{" "}
              <code className="font-mono text-[12.5px]">#{VERIFIED_EVIDENCE.allowanceId}</code>: 5.00 per payment, 20.00 per period, locked
              after a refusal (<TxLink hash={VERIFIED_EVIDENCE.allowanceRevokedTx} label="revoked afterwards" />). We published these test
              prices so you can check the results. Report delivery was not part of this test.
            </p>
          </div>
          <Button variant="ink" size="sm" onClick={onSwitchLive}>
            Try live with wallet →
          </Button>
        </div>

        {/* Verified scenarios table (strictly separating Winner Flag, Escrow Funded, and Seller Paid per R2-L03) */}
        <Button variant="outline" size="sm" className="mt-4 md:hidden" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? "Hide the results" : "Show all four results"}
        </Button>
        <div className={cx(open ? "block" : "hidden md:block", "mt-5 overflow-x-auto rounded-xl border border-line")}>
          <table className="w-full min-w-[780px] text-left text-[13px]">
            <thead className="bg-paper-2/70 font-mono text-[12px] uppercase tracking-[0.12em] text-muted">
              <tr>
                <th className="px-3.5 py-2.5">Auction</th>
                <th className="px-3.5 py-2.5">Rule</th>
                <th className="px-3.5 py-2.5">Prices (S0 / S1 / S2)</th>
                <th className="px-3.5 py-2.5">1. Lowest</th>
                <th className="px-3.5 py-2.5">2. Money moved</th>
                <th className="px-3.5 py-2.5">3. Paid out (S0 / S1 / S2)</th>
                <th className="px-3.5 py-2.5">Zama compute / settlement</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line bg-card">
              {VERIFIED_EVIDENCE.scenarios.map((sc) => (
                <tr key={sc.id}>
                  <td className="px-3.5 py-3">
                    <p className="font-semibold text-ink">
                      {sc.id} (auction #{sc.rfqId})
                    </p>
                    <p className="text-[12px] text-muted">{sc.auditTitle}</p>
                  </td>
                  <td className="px-3.5 py-3">
                    <Badge tone="neutral">{sc.pricing === "first_price" ? "First-price" : "Second-price"}</Badge>
                  </td>
                  <td className="px-3.5 py-3 font-mono text-[12px] tabular">
                    {sc.disclosedQuotes.map((q) => formatToken(q)).join(" / ")}
                  </td>
                  <td className="px-3.5 py-3 text-[12.5px]">
                    Seller {sc.winnerIndex}
                    {sc.escrowReceived === 0n && <span className="block text-[12px] text-muted">(not paid)</span>}
                  </td>
                  <td className="px-3.5 py-3 font-mono text-[12px] tabular">
                    <span className={sc.escrowReceived > 0n ? "font-semibold text-moss" : "font-semibold text-seal-ink"}>
                      {formatToken(sc.escrowReceived)}
                    </span>
                  </td>
                  <td className="px-3.5 py-3 font-mono text-[12px] tabular">
                    {sc.sellerPayouts.map((p) => formatToken(p)).join(" / ")}
                  </td>
                  <td className="px-3.5 py-3 font-mono text-[12px] tabular">
                    {(sc.settleHcu / 1_000_000).toFixed(2)}M units
                    <div>
                      <TxLink hash={sc.settleTx} />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Reconciliation & ACL proof strip */}
        <div className="mt-5 grid gap-4 md:grid-cols-2">
          <div className={cx(open ? "block" : "hidden md:block", "rounded-xl border border-line bg-paper/60 p-4")}>
            <p className="font-mono text-[12px] uppercase tracking-[0.14em] text-muted">Balances after the four auctions</p>
            <dl className="mt-2.5 grid grid-cols-2 gap-2 text-[13px] tabular">
              <dt className="text-ink-2">Owner</dt>
              <dd className="font-mono font-semibold text-ink">-4.65 {TOKEN_SYMBOL}</dd>
              <dt className="text-ink-2">Seller 0 (AlphaFlow)</dt>
              <dd className="font-mono font-semibold text-moss">+1.90 {TOKEN_SYMBOL}</dd>
              <dt className="text-ink-2">Seller 1 (Meridian)</dt>
              <dd className="font-mono font-semibold text-moss">+2.75 {TOKEN_SYMBOL}</dd>
              <dt className="text-ink-2">Seller 2 (Keystone)</dt>
              <dd className="font-mono text-muted">0.00 {TOKEN_SYMBOL}</dd>
            </dl>
          </div>

          <div className="rounded-xl border border-line bg-paper/60 p-4">
            <p className="font-mono text-[12px] uppercase tracking-[0.14em] text-seal">
              6 attempts to read a secret, all refused by Zama
            </p>
            <ul className="mt-2 space-y-1 text-[12.5px] text-ink-2">
              {VERIFIED_EVIDENCE.aclRefusals.map((r) => (
                <li key={r.label} className="flex items-center justify-between gap-2">
                  <span>{r.label}</span>
                  <span className="font-mono text-[12px] text-seal-ink">REFUSED</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </Card>
    </div>
  );
}

/** Live Interactive Buyer / Owner Workspace (keyed by connected wallet address). */
function LiveBuyerWorkspace({
  account,
  chainId,
  walletClient,
}: {
  readonly account: Address;
  readonly chainId: number;
  readonly walletClient: WalletClient;
}) {
  const qc = useQueryClient();
  const setupRunner = useRunner();
  const openRunner = useRunner();
  const fheState = useSyncExternalStore(fheStore.subscribe, fheStore.getSnapshot, fheStore.getServerSnapshot);
  useRefreshAfterTx([["rfq-snapshot"], ["rfq-active-scan"], ["allowances", account], ["operator", account], ["provider-approvals"]]);

  const [savedAddresses, setSavedAddresses] = useState<Address[]>(() => loadSavedRfqAddresses(account));
  const [selectedRfq, setSelectedRfq] = useState<Address>(() => savedAddresses[0] ?? ADDRESSES.rfq);
  const selectedRfqRef = useRef<Address>(selectedRfq);
  const pendingPersistRfqRef = useRef<Address | null>(null);
  const [customAddrInput, setCustomAddrInput] = useState("");
  const [customAddrError, setCustomAddrError] = useState<string | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);

  // Setup inputs
  const [deployOperatorInput, setDeployOperatorInput] = useState("");
  const [setOperatorInput, setSetOperatorInput] = useState("");
  const [perTxCapInput, setPerTxCapInput] = useState("5.00");
  const [periodCapInput, setPeriodCapInput] = useState("20.00");
  const [enableTripwire, setEnableTripwire] = useState(true);
  const [bindExistingIdInput, setBindExistingIdInput] = useState("");
  const [sellerInputs, setSellerInputs] = useState<[string, string, string]>([
    VERIFIED_EVIDENCE.addresses.sellers[0].address,
    VERIFIED_EVIDENCE.addresses.sellers[1].address,
    VERIFIED_EVIDENCE.addresses.sellers[2].address,
  ]);
  // Explicit toggle for whether slot 2 is included in the new RFQ (allows choosing 2 or 3 providers in tie-priority order).
  const [includeSlot2, setIncludeSlot2] = useState(true);
  const [policyDraft, setPolicyDraft] = useState<{ rfq: Address; minQuotes: string; allowOpSecondPrice: boolean } | null>(null);

  // New Procurement Request form state
  const [orderIdInput, setOrderIdInput] = useState(() => `order-${Date.now().toString(36)}`);
  const [serviceDescInput, setServiceDescInput] = useState<string>(SERVICE_PRESETS[0].description);
  const [quoteWindowSec, setQuoteWindowSec] = useState("180");
  const [settleWindowSec, setSettleWindowSec] = useState("3600");
  const [pricingMode, setPricingMode] = useState<RfqPricingMode>("first_price");
  const [secondPriceAcknowledged, setSecondPriceAcknowledged] = useState(false);

  // Pending tx recovery state, M-03 rebind confirmation & interrupted allowance setup checkpoint (strictly scoped to `(account, selectedRfq)`!)
  const [storageTick, setStorageTick] = useState(0);
  const [pendingTxs, setPendingTxs] = useState<PendingRfqTx[]>(() => loadPendingTxs(account, selectedRfq));
  const [recoveryResults, setRecoveryResults] = useState<Record<string, TxReceiptRecovery>>({});
  const [pendingRebind, setPendingRebind] = useState<PendingRebindConfirmation | null>(null);
  const [rebindScanning, setRebindScanning] = useState(false);
  const [allowanceCheckpoint, setAllowanceCheckpoint] = useState<AllowanceSetupCheckpoint | null>(() =>
    loadAllowanceCheckpoint(account, selectedRfq),
  );

  function selectRfq(addr: Address, options?: { readonly persistWhenVerified?: boolean }) {
    qc.removeQueries({ queryKey: ["rfq-snapshot"] });
    selectedRfqRef.current = addr;
    setSelectedRfq(addr);
    pendingPersistRfqRef.current = options?.persistWhenVerified ? addr : null;
    setPendingTxs(loadPendingTxs(account, addr));
    setAllowanceCheckpoint(loadAllowanceCheckpoint(account, addr));
    setPendingRebind(null);
    setRecoveryResults({});
    setSetupError(null);
    setOpenError(null);
    setPolicyDraft(null);
    setupRunner.reset();
    openRunner.reset();
  }

  const snapshot = useQuery({
    queryKey: ["rfq-snapshot", chainId, selectedRfq, account],
    queryFn: async () => {
      const targetRfq = selectedRfq;
      const data = await readRfqDashboardSnapshot(targetRfq);
      // L-02: Only persist custom loaded addresses to localStorage AFTER cryptographic verification succeeds.
      if (
        data.verification.status === "verified" &&
        pendingPersistRfqRef.current &&
        isAddressEqual(pendingPersistRfqRef.current, targetRfq)
      ) {
        pendingPersistRfqRef.current = null;
        const nextSaved = rememberRfqAddress(account, targetRfq);
        if (isAddressEqual(selectedRfqRef.current, targetRfq)) {
          setSavedAddresses(nextSaved);
        }
      }
      // M-03: Auto-reconcile any interrupted checkpoint once on-chain state proves that allowanceId is already bound!
      const savedCp = loadAllowanceCheckpoint(account, targetRfq);
      if (
        savedCp &&
        savedCp.allowanceId &&
        data.state &&
        data.state.allowanceId === BigInt(savedCp.allowanceId)
      ) {
        clearAllowanceCheckpoint(account, targetRfq);
        if (isAddressEqual(selectedRfqRef.current, targetRfq)) {
          setAllowanceCheckpoint(null);
        }
      }
      return data;
    },
    staleTime: 0,
    refetchInterval: 20_000,
  });
  const allowancesQuery = useQuery({
    queryKey: ["allowances", account],
    queryFn: () => listAllowances({ owner: account }),
    refetchInterval: 30_000,
  });

  const verification = snapshot.data?.verification;
  const verificationBadge = resolveVerificationBadge(
    verification,
    snapshot.isPending,
    snapshot.isError,
    snapshot.isError ? errorMessage(snapshot.error) : undefined,
  );
  const isVerifiedContract = verificationBadge.allowSensitiveActions;

  // Live on-chain `approvedSeller` checkmarks for the 3 provider input slots (only enabled for verified contracts!).
  const candidateSellers = useMemo(
    () =>
      sellerInputs.map((raw) => {
        const trimmed = raw.trim();
        return isAddress(trimmed) ? getAddress(trimmed) : null;
      }),
    [sellerInputs],
  );
  const providerApprovals = useQuery({
    queryKey: ["provider-approvals", CHAIN_ID, selectedRfq, candidateSellers],
    enabled: isVerifiedContract,
    queryFn: async () => {
      const pc = publicClient();
      const entries = await Promise.all(
        candidateSellers.map(async (addr) => {
          if (!addr) return null;
          const [approved, epoch] = await Promise.all([
            pc.readContract({ address: selectedRfq, abi: stipendRfqAbi, functionName: "approvedSeller", args: [addr] }),
            pc.readContract({ address: selectedRfq, abi: stipendRfqAbi, functionName: "sellerEpoch", args: [addr] }),
          ]);
          return { address: addr, approved, epoch };
        }),
      );
      return entries;
    },
    refetchInterval: 20_000,
  });

  const contractState = isVerifiedContract ? snapshot.data?.state : null;
  const isOwner = Boolean(isVerifiedContract && contractState && isAddressEqual(account, contractState.owner));
  const isOperator = Boolean(isVerifiedContract && contractState && isAddressEqual(account, contractState.operator));
  const isReferenceContract = isAddressEqual(selectedRfq, ADDRESSES.rfq);

  const effectiveMinQuotes =
    policyDraft && isAddressEqual(policyDraft.rfq, selectedRfq)
      ? policyDraft.minQuotes
      : String(contractState?.minQuotes ?? 2);
  const effectiveAllowOpSecondPrice =
    policyDraft && isAddressEqual(policyDraft.rfq, selectedRfq)
      ? policyDraft.allowOpSecondPrice
      : Boolean(contractState?.operatorMaySecondPrice);

  const operatorBlockedSecondPrice = isOperator && !isOwner && Boolean(contractState && !contractState.operatorMaySecondPrice);

  const eligibleAllowances = useMemo(
    () => (allowancesQuery.data ?? []).filter((a) => !a.revoked && isAddressEqual(a.agent, selectedRfq)),
    [allowancesQuery.data, selectedRfq],
  );

  const orderMetaByRef = useMemo(() => {
    const map = new Map<string, ReturnType<typeof loadOrderMeta>[number]>();
    if (storageTick < 0) return map;
    for (const m of loadOrderMeta(account, selectedRfq)) {
      map.set(m.orderRef.toLowerCase(), m);
    }
    return map;
  }, [account, selectedRfq, storageTick]);

  const refreshAll = (targetRfq: Address = selectedRfq) => {
    setStorageTick((t) => t + 1);
    if (isAddressEqual(selectedRfqRef.current, targetRfq)) {
      setPendingTxs(loadPendingTxs(account, targetRfq));
      setAllowanceCheckpoint(loadAllowanceCheckpoint(account, targetRfq));
    }
    void qc.invalidateQueries({ queryKey: ["rfq-snapshot", chainId, targetRfq, account] });
    void qc.invalidateQueries({ queryKey: ["rfq-active-scan", chainId, targetRfq] });
    void qc.invalidateQueries({ queryKey: ["allowances", account] });
    void qc.invalidateQueries({ queryKey: ["provider-approvals", CHAIN_ID, targetRfq] });
  };

  async function handleDeployOwnRfq() {
    setSetupError(null);
    setupRunner.reset();
    const opRaw = deployOperatorInput.trim();
    if (opRaw && !isAddress(opRaw)) {
      setSetupError("Operator address must be a valid EVM address (or leave empty for owner-only).");
      return;
    }
    const pendingId = `deploy-${account}-${currentEpochMs()}`;
    let submittedHash: string | null = null;
    const deployed = await setupRunner.run(async (ctl) => {
      try {
        const res = await deployOwnRfqContract(walletClient, opRaw ? getAddress(opRaw) : undefined, ctl, (hash) => {
          submittedHash = hash;
          setPendingTxs(
            upsertPendingTx(
              account,
              {
                id: pendingId,
                chainId: CHAIN_ID,
                rfqAddress: selectedRfq,
                account,
                action: "deploy_rfq",
                txHash: hash,
                createdAt: Date.now(),
                status: "submitted",
                note: "Deploying new StipendRFQ contract",
              },
              selectedRfq,
            ),
          );
        });
        setPendingTxs(removePendingTx(account, pendingId, selectedRfq));
        return res;
      } catch (e) {
        if (!submittedHash || e instanceof ContractRevertError) {
          setPendingTxs(removePendingTx(account, pendingId, selectedRfq));
        }
        throw e;
      }
    });
    if (deployed) {
      const nextSaved = rememberRfqAddress(account, deployed.rfqAddress);
      setSavedAddresses(nextSaved);
      selectRfq(deployed.rfqAddress);
      refreshAll(deployed.rfqAddress);
    }
  }

  async function handleSetOperator(clearToZero = false) {
    if (!isOwner || !isVerifiedContract) return;
    setSetupError(null);
    setupRunner.reset();
    const raw = setOperatorInput.trim();
    if (!clearToZero && !isAddress(raw)) {
      setSetupError("Enter a valid EVM operator address (or click Clear operator).");
      return;
    }
    const target = clearToZero ? zeroAddress : getAddress(raw);
    const ok = await setupRunner.run(async (ctl) => {
      await assertVerifiedBrowserRfq(selectedRfq, { expectedOwner: account });
      const rfqOwner = await rfqOwnerClient(walletClient, selectedRfq, ctl, "operator update");
      await rfqOwner.setOperator(target);
      return true;
    });
    if (ok) {
      setSetOperatorInput("");
      refreshAll();
    }
  }

  // Full non-truncated scan of ALL RFQs `1..(nextRfqId - 1)` for M-03 allowance rebind impact assessment.
  const activeRfqScanQuery = useQuery({
    queryKey: [
      "rfq-active-scan",
      chainId,
      selectedRfq,
      contractState?.nextRfqId.toString() ?? "0",
      contractState?.bindingEpoch.toString() ?? "0",
    ],
    enabled: isVerifiedContract && Boolean(contractState) && isOwner,
    staleTime: 0,
    queryFn: () => scanActiveRfqsForRebind(publicClient(), selectedRfq, contractState!),
  });

  // M-03: Unresolved recovery checkpoint (strictly scoped to selectedRfq and hidden once on-chain allowanceId matches).
  const creationBlocked = pendingTxs.some(pendingCreate);
  const unresolvedCheckpoint =
    allowanceCheckpoint &&
    isAddressEqual(allowanceCheckpoint.rfqAddress, selectedRfq) &&
    allowanceCheckpoint.allowanceCreatedDone &&
    allowanceCheckpoint.allowanceId &&
    (!contractState || contractState.allowanceId !== BigInt(allowanceCheckpoint.allowanceId))
      ? allowanceCheckpoint
      : null;

  const recoveryPrompt = visibleRecoveryCheckpoint(unresolvedCheckpoint, setupRunner.busy);
  const parsedBindInputId = /^[1-9][0-9]*$/.test(bindExistingIdInput.trim()) ? BigInt(bindExistingIdInput.trim()) : null;
  const createInputsKey = `${perTxCapInput.trim()}|${periodCapInput.trim()}|${enableTripwire ? "1" : "0"}`;
  const liveRebindContext = contractState
    ? {
        account,
        rfqAddress: selectedRfq,
        currentAllowanceId: contractState.allowanceId,
        currentBindingEpoch: contractState.bindingEpoch,
        currentNextRfqId: contractState.nextRfqId,
        currentBindInputId: parsedBindInputId,
        currentCheckpointAllowanceId: unresolvedCheckpoint?.allowanceId ? BigInt(unresolvedCheckpoint.allowanceId) : null,
        currentCreateInputsKey: createInputsKey,
      }
    : null;
  const pendingRebindValidity =
    pendingRebind && liveRebindContext ? validatePendingRebindConfirmation(pendingRebind, liveRebindContext) : null;
  const canConfirmPendingRebind = Boolean(
    pendingRebind && liveRebindContext && canConfirmRebind(pendingRebind, liveRebindContext),
  );

  /** Authoritatively reads contract state + scans ALL RFQs `1..nextRfqId-1` before deciding whether rebind confirmation is required. */
  async function prepareOrExecuteBind(action: PendingBindAction) {
    if (!isOwner || !isVerifiedContract) return;
    setSetupError(null);
    setPendingRebind(null);
    setupRunner.reset();

    if (action.type === "create_and_bind") {
      if (creationBlocked || loadPendingTxs(account, selectedRfq).some(pendingCreate)) {
        setSetupError("Check the pending allowance transaction before creating another.");
        return;
      }
      if (unresolvedCheckpoint) {
        setSetupError(
          `Allowance #${unresolvedCheckpoint.allowanceId} is already created and waiting to finish setup; resume or dismiss the recovery banner first to avoid creating a duplicate allowance.`,
        );
        return;
      }
      const perTx = parseTokenInput(perTxCapInput);
      const period = parseTokenInput(periodCapInput);
      if (!perTx || !period) {
        setSetupError("Enter valid positive per-tx and period caps (up to 6 decimals).");
        return;
      }
      if (period < perTx) {
        setSetupError("Period cap must be at least the per-payment cap.");
        return;
      }
    }

    const targetRfq = selectedRfq;
    const capturedCreateInputsKey = createInputsKey;
    setRebindScanning(true);
    try {
      await assertVerifiedBrowserRfq(targetRfq, { expectedOwner: account });
      const liveState = await getRfqContractState(publicClient(), targetRfq);
      const scan = await scanActiveRfqsForRebind(publicClient(), targetRfq, liveState);
      // Abort silently if user switched contracts while the async scan was in flight (Finding 6).
      if (!isAddressEqual(selectedRfqRef.current, targetRfq)) return;
      // Refresh the visible active-RFQ summary cache with this authoritative scan result (Reviewer 4 Low-1).
      qc.setQueryData(
        ["rfq-active-scan", chainId, targetRfq, liveState.nextRfqId.toString(), liveState.bindingEpoch.toString()],
        scan,
      );

      const targetAllowanceId = action.type === "create_and_bind" ? null : action.allowanceId;
      const impact = assessAllowanceRebindImpact({
        currentAllowanceId: liveState.allowanceId,
        currentBindingEpoch: liveState.bindingEpoch,
        targetAllowanceId,
        activeRfqs: scan.activeRfqs,
        scanComplete: scan.scanComplete,
      });

      if (impact.requiresConfirmation) {
        // Sync React Query snapshot cache when chain state moved ahead of the 20s poll so the fresh confirmation
        // panel does NOT immediately self-invalidate against stale cached nextRfqId / bindingEpoch / allowanceId.
        const cacheStale =
          !contractState ||
          contractState.allowanceId !== liveState.allowanceId ||
          contractState.bindingEpoch !== liveState.bindingEpoch ||
          contractState.nextRfqId !== liveState.nextRfqId;
        if (cacheStale) {
          await qc.refetchQueries({ queryKey: ["rfq-snapshot", chainId, targetRfq, account] });
          void qc.invalidateQueries({ queryKey: ["rfq-active-scan", chainId, targetRfq] });
          if (!isAddressEqual(selectedRfqRef.current, targetRfq)) return;
        }
        setPendingRebind({
          account,
          rfqAddress: targetRfq,
          currentAllowanceId: liveState.allowanceId,
          currentBindingEpoch: liveState.bindingEpoch,
          currentNextRfqId: liveState.nextRfqId,
          ...(action.type === "create_and_bind" ? { createInputsKey: capturedCreateInputsKey } : {}),
          action,
          impact,
          sameIdOptIn: false,
        });
        return;
      }

      // Clean first bind with 0 active auctions and complete scan -> clear scanning label before tx signing (Reviewer 4 Low-2).
      setRebindScanning(false);
      await executeConfirmedBind(action, liveState.allowanceId, liveState.bindingEpoch, liveState.nextRfqId, false);
    } catch (e) {
      if (isAddressEqual(selectedRfqRef.current, targetRfq)) setSetupError(errorMessage(e));
    } finally {
      setRebindScanning(false);
    }
  }

  async function executeConfirmedBind(
    action: PendingBindAction,
    expectedAllowanceId: bigint,
    expectedBindingEpoch: bigint,
    expectedNextRfqId: bigint,
    sameIdOptIn: boolean,
  ) {
    const targetRfq = selectedRfq;
    const setPendingIfCurrent = (next: PendingRfqTx[]) => {
      if (isAddressEqual(selectedRfqRef.current, targetRfq)) setPendingTxs(next);
    };
    const setCheckpointIfCurrent = (next: AllowanceSetupCheckpoint | null) => {
      if (isAddressEqual(selectedRfqRef.current, targetRfq)) setAllowanceCheckpoint(next);
    };

    setSetupError(null);
    setPendingRebind(null);

    if (action.type === "bind_existing") {
      const pendingId = `bind-${targetRfq}-${action.allowanceId.toString()}-${currentEpochMs()}`;
      let submittedHash: string | null = null;
      let staleShift = false;
      const ok = await setupRunner.run(async (ctl) => {
        try {
          await assertVerifiedBrowserRfq(targetRfq, { expectedOwner: account });
          const preSignState = await getRfqContractState(publicClient(), targetRfq);
          if (
            preSignState.bindingEpoch !== expectedBindingEpoch ||
            preSignState.allowanceId !== expectedAllowanceId ||
            preSignState.nextRfqId !== expectedNextRfqId
          ) {
            staleShift = true;
            throw new StipendError(
              "rfq_stale_binding",
              "Contract binding state or open RFQ count shifted on chain before signing; state refreshed — review impact and try again.",
            );
          }
          const rfqOwner = await rfqOwnerClient(walletClient, targetRfq, ctl, "allowance binding");
          await rfqOwner.bindAllowance(action.allowanceId, {
            expectedBindingEpoch,
            rejectSameId: !sameIdOptIn,
            onSubmitted: (hash) => {
              submittedHash = hash;
              setPendingIfCurrent(
                upsertPendingTx(
                  account,
                  {
                    id: pendingId,
                    chainId: CHAIN_ID,
                    rfqAddress: targetRfq,
                    account,
                    action: "bind_allowance",
                    txHash: hash,
                    createdAt: Date.now(),
                    status: "submitted",
                  },
                  targetRfq,
                ),
              );
            },
          });
          setPendingIfCurrent(removePendingTx(account, pendingId, targetRfq));
          if (loadAllowanceCheckpoint(account, targetRfq)?.allowanceId === action.allowanceId.toString()) {
            clearAllowanceCheckpoint(account, targetRfq);
            setCheckpointIfCurrent(null);
          }
          return true;
        } catch (e) {
          if (e instanceof StipendError && e.code === "rfq_stale_binding") {
            staleShift = true;
          }
          if (!submittedHash || e instanceof ContractRevertError) {
            setPendingIfCurrent(removePendingTx(account, pendingId, targetRfq));
          }
          throw e;
        }
      });
      if (ok || staleShift || submittedHash) refreshAll(targetRfq);
      return;
    }

    // Fail closed on resume_checkpoint if the checkpoint was dismissed or desynced — NEVER fall through to createAllowance()!
    let resuming: AllowanceSetupCheckpoint | null = null;
    if (action.type === "resume_checkpoint") {
      const storedCp = loadAllowanceCheckpoint(account, targetRfq);
      if (
        !unresolvedCheckpoint ||
        !unresolvedCheckpoint.allowanceCreatedDone ||
        unresolvedCheckpoint.allowanceId !== action.allowanceId.toString() ||
        !storedCp ||
        storedCp.allowanceId !== action.allowanceId.toString()
      ) {
        setSetupError("Interrupted setup checkpoint was dismissed or already resolved; refusing to create a duplicate allowance.");
        return;
      }
      resuming = unresolvedCheckpoint;
    }

    const perTx = resuming ? null : parseTokenInput(perTxCapInput);
    const period = resuming ? null : parseTokenInput(periodCapInput);
    if (!resuming && (!perTx || !period || period < perTx)) {
      setSetupError("Enter valid positive per-tx and period caps (period cap >= per-tx cap).");
      return;
    }

    let cp: AllowanceSetupCheckpoint = resuming ?? {
      rfqAddress: targetRfq,
      account,
      allowanceId: null,
      enableTripwire,
      authorizedDone: false,
      allowanceCreatedDone: false,
      tripwireDone: false,
      bindDone: false,
      lastFailedStep: null,
      updatedAt: currentEpochMs(),
    };

    const persistCp = (next: AllowanceSetupCheckpoint) => {
      const stored = loadAllowanceCheckpoint(account, targetRfq);
      if (stored?.allowanceId && stored.allowanceId !== next.allowanceId && BigInt(stored.allowanceId) !== expectedAllowanceId) {
        setCheckpointIfCurrent(stored);
        throw new Error("Another tab has an unfinished allowance. Resume that setup first.");
      }
      cp = { ...next, updatedAt: Date.now() };
      saveAllowanceCheckpoint(account, cp);
      setCheckpointIfCurrent(cp.bindDone ? null : cp);
    };

    let staleShift = false;
    let submittedBindHash: string | null = null;
    let submittedCreateHash: string | null = null;
    const ok = await setupRunner.run(async (ctl) => {
      // H-01 + M-03 fail-closed pre-sign re-verification right before any financial tx!
      await assertVerifiedBrowserRfq(targetRfq, { expectedOwner: account });
      const preSignState = await getRfqContractState(publicClient(), targetRfq);
      if (
        preSignState.bindingEpoch !== expectedBindingEpoch ||
        preSignState.allowanceId !== expectedAllowanceId ||
        preSignState.nextRfqId !== expectedNextRfqId
      ) {
        staleShift = true;
        throw new StipendError(
          "rfq_stale_binding",
          "Contract binding state or open RFQ count shifted on chain before signing; state refreshed — review impact and try again.",
        );
      }

      const nextStep = nextAllowanceRecoveryStep(cp);
      let allowanceIdToBind = cp.allowanceId ? BigInt(cp.allowanceId) : null;

      if (nextStep === "authorize" || nextStep === "create_allowance" || nextStep === "set_tripwire") {
        const [stipendOwner, latestBlock] = await Promise.all([
          ownerClient(walletClient, ctl, "Stipend operator / allowance"),
          publicClient().getBlock({ blockTag: "latest" }),
        ]);

        if (!cp.authorizedDone && !cp.allowanceCreatedDone) {
          try {
            const authorized = await stipendOwner.isAuthorized();
            if (!authorized) {
              await stipendOwner.authorize({ durationSeconds: 7 * 86_400 });
            }
            persistCp({ ...cp, authorizedDone: true, lastFailedStep: null });
          } catch (e) {
            persistCp({ ...cp, lastFailedStep: "authorize" });
            throw e;
          }
        }

        if (!cp.allowanceCreatedDone || !allowanceIdToBind) {
          const id = `create-allowance-${targetRfq}-${Date.now()}`;
          const remember = (hash?: PendingRfqTx["txHash"]) => {
            const rows = upsertPendingTx(account, {
              id, chainId: CHAIN_ID, rfqAddress: targetRfq, account,
              action: "bind_allowance", txHash: hash, createdAt: Date.now(),
              status: hash ? "submitted" : "awaiting_signature",
              note: "Stipend V3 createAllowance — reconcile before retrying",
            }, targetRfq);
            setPendingIfCurrent(rows);
            if (!rows.some((t) => t.id === id && t.txHash === hash)) {
              throw new Error("Could not save allowance recovery state. Check wallet activity before retrying.");
            }
          };
          try {
            ctl.step("encrypt", "Encrypting per-tx and period caps locally in this browser (Zama FHE)");
            const now = Number(latestBlock.timestamp);
            const created = await stipendOwner.createAllowance({
              agent: targetRfq,
              perTxCap: perTx!,
              periodCap: period!,
              periodSeconds: 86_400,
              expiresAt: now + 7 * 86_400,
              maxPaymentsPerPeriod: 20,
            }, {
              beforeSend: () => {
                const existing = loadAllowanceCheckpoint(account, targetRfq);
                if (loadPendingTxs(account, targetRfq).some(pendingCreate) ||
                    (existing?.allowanceId && BigInt(existing.allowanceId) !== expectedAllowanceId)) {
                  throw new Error("Another allowance setup is pending. Refresh and reconcile first.");
                }
                remember();
              },
              onSubmitted: (hash) => {
                submittedCreateHash = hash;
                remember(hash);
              },
            });
            allowanceIdToBind = created.id;
            // Immediately persist the newly created allowanceId so any subsequent failure recovers WITHOUT creating a duplicate!
            persistCp({
              ...cp,
              authorizedDone: true,
              allowanceCreatedDone: true,
              allowanceId: created.id.toString(),
              lastFailedStep: null,
            });
            if (loadAllowanceCheckpoint(account, targetRfq)?.allowanceId !== created.id.toString()) {
              throw new Error("Could not persist the new allowance. Reconcile the transaction before continuing.");
            }
            setPendingIfCurrent(removePendingTx(account, id, targetRfq));
          } catch (e) {
            if (submittedCreateHash) throw e;
            if (e instanceof ContractRevertError || errorMessage(e) === "Request rejected in the wallet.") {
              setPendingIfCurrent(removePendingTx(account, id, targetRfq));
            }
            persistCp({ ...cp, lastFailedStep: "create_allowance" });
            throw e;
          }
        }

        if (cp.enableTripwire && !cp.tripwireDone) {
          try {
            // Avoid duplicate setTripwire prompt if a prior timed-out tx already enabled it on chain.
            const tw = await stipendOwner.getTripwireState(allowanceIdToBind);
            if (!tw.enabled) {
              await stipendOwner.setTripwire(allowanceIdToBind, true);
            }
            persistCp({ ...cp, tripwireDone: true, lastFailedStep: null });
          } catch (e) {
            persistCp({ ...cp, lastFailedStep: "set_tripwire" });
            throw e;
          }
        }
      }

      if (!allowanceIdToBind) {
        throw new Error("Missing allowance ID to bind.");
      }

      const bindPendingId = `bind-${targetRfq}-${allowanceIdToBind.toString()}-${Date.now()}`;
      try {
        // Re-check authoritative bindingEpoch, allowanceId, and nextRfqId RIGHT BEFORE destructive bindAllowance
        // (preceding authorize / createAllowance / setTripwire txs may take 20-45s during which an operator could open an RFQ).
        // Allowance #ID is already safely saved in the recovery checkpoint, so aborting here is completely lossless.
        const preBindState = await getRfqContractState(publicClient(), targetRfq);
        if (
          preBindState.bindingEpoch !== expectedBindingEpoch ||
          preBindState.allowanceId !== expectedAllowanceId ||
          preBindState.nextRfqId !== expectedNextRfqId
        ) {
          staleShift = true;
          throw new StipendError(
            "rfq_stale_binding",
            `Allowance #${allowanceIdToBind.toString()} was created and saved in recovery, but contract state or open RFQ count shifted before bindAllowance; review the updated impact and click Resume setup to bind.`,
          );
        }

        const rfqOwner = await rfqOwnerClient(walletClient, targetRfq, ctl, "allowance binding");
        await rfqOwner.bindAllowance(allowanceIdToBind, {
          expectedBindingEpoch,
          rejectSameId: !sameIdOptIn,
          onSubmitted: (hash) => {
            submittedBindHash = hash;
            setPendingIfCurrent(
              upsertPendingTx(
                account,
                {
                  id: bindPendingId,
                  chainId: CHAIN_ID,
                  rfqAddress: targetRfq,
                  account,
                  action: "bind_allowance",
                  txHash: hash,
                  createdAt: Date.now(),
                  status: "submitted",
                },
                targetRfq,
              ),
            );
          },
        });
        setPendingIfCurrent(removePendingTx(account, bindPendingId, targetRfq));
        clearAllowanceCheckpoint(account, targetRfq);
        setCheckpointIfCurrent(null);
      } catch (e) {
        if (e instanceof StipendError && e.code === "rfq_stale_binding") {
          staleShift = true;
        }
        if (!submittedBindHash || e instanceof ContractRevertError) {
          setPendingIfCurrent(removePendingTx(account, bindPendingId, targetRfq));
        }
        persistCp({ ...cp, lastFailedStep: "bind_allowance" });
        throw e;
      }
      return true;
    });
    if (ok || staleShift || submittedBindHash || submittedCreateHash) refreshAll(targetRfq);
  }

  async function handleCreateAndBindAllowance() {
    await prepareOrExecuteBind({ type: "create_and_bind" });
  }

  async function handleBindExistingAllowance() {
    if (!/^[1-9][0-9]*$/.test(bindExistingIdInput.trim())) {
      setSetupError("Enter a positive allowance ID whose agent is this StipendRFQ contract.");
      return;
    }
    await prepareOrExecuteBind({ type: "bind_existing", allowanceId: BigInt(bindExistingIdInput.trim()) });
  }

  async function handleConfirmPendingRebind() {
    if (!pendingRebind || !liveRebindContext || !canConfirmRebind(pendingRebind, liveRebindContext)) return;
    await executeConfirmedBind(
      pendingRebind.action,
      pendingRebind.currentAllowanceId,
      pendingRebind.currentBindingEpoch,
      pendingRebind.currentNextRfqId,
      pendingRebind.sameIdOptIn,
    );
  }

  async function handleApproveSellers() {
    if (!isOwner || !isVerifiedContract) return;
    setSetupError(null);
    setupRunner.reset();
    const valid = sellerInputs.map((s) => s.trim()).filter(Boolean);
    if (valid.length < RFQ_MIN_SELLERS || valid.length > RFQ_MAX_SELLERS || valid.some((s) => !isAddress(s))) {
      setSetupError("Enter 2 to 3 valid EVM seller addresses.");
      return;
    }
    const normalized = valid.map((s) => getAddress(s));
    const ok = await setupRunner.run(async (ctl) => {
      await assertVerifiedBrowserRfq(selectedRfq, { expectedOwner: account });
      const rfqOwner = await rfqOwnerClient(walletClient, selectedRfq, ctl, "seller approval");
      await rfqOwner.setSellers(normalized, true);
      return true;
    });
    if (ok) refreshAll();
  }

  async function handleRevokeSellers() {
    if (!isOwner || !isVerifiedContract) return;
    setSetupError(null);
    setupRunner.reset();
    const nonEmpty = sellerInputs.map((s) => s.trim()).filter(Boolean);
    if (nonEmpty.length === 0 || nonEmpty.some((s) => !isAddress(s))) {
      setSetupError("Every non-empty seller slot must be a valid EVM address before revoking.");
      return;
    }
    const ok = await setupRunner.run(async (ctl) => {
      await assertVerifiedBrowserRfq(selectedRfq, { expectedOwner: account });
      const rfqOwner = await rfqOwnerClient(walletClient, selectedRfq, ctl, "seller revocation");
      await rfqOwner.setSellers(nonEmpty.map((s) => getAddress(s)), false);
      return true;
    });
    if (ok) refreshAll();
  }

  async function handleUpdatePolicy() {
    if (!isOwner || !isVerifiedContract) return;
    setSetupError(null);
    setupRunner.reset();
    const mq = Number(effectiveMinQuotes);
    if (!Number.isInteger(mq) || mq < 1 || mq > 3) {
      setSetupError("Minimum quotes quorum must be 1, 2, or 3 (recommended: 2).");
      return;
    }
    const ok = await setupRunner.run(async (ctl) => {
      await assertVerifiedBrowserRfq(selectedRfq, { expectedOwner: account });
      const rfqOwner = await rfqOwnerClient(walletClient, selectedRfq, ctl, "policy update");
      await rfqOwner.setPolicy({ minQuotes: mq, operatorMaySecondPrice: effectiveAllowOpSecondPrice });
      return true;
    });
    if (ok) {
      setPolicyDraft(null);
      refreshAll();
    }
  }

  async function handleRecoverStray() {
    if (!isOwner || !isVerifiedContract) return;
    setSetupError(null);
    setupRunner.reset();
    const ok = await setupRunner.run(async (ctl) => {
      await assertVerifiedBrowserRfq(selectedRfq, { expectedOwner: account });
      const rfqOwner = await rfqOwnerClient(walletClient, selectedRfq, ctl, "stray balance recovery");
      await rfqOwner.recoverStrayBalance();
      return true;
    });
    if (ok) refreshAll();
  }

  // Active ordered provider list for Section 2 (2 or 3 slots in tie-priority order).
  const activeInviteSlots = includeSlot2 ? [0, 1, 2] : [0, 1];
  const invitedSellers = activeInviteSlots
    .map((i) => candidateSellers[i])
    .filter((a): a is Address => a !== null);

  async function handleOpenRfq() {
    setOpenError(null);
    openRunner.reset();
    if (!isVerifiedContract || !contractState) {
      setOpenError("Cannot open an RFQ on an unverified StipendRFQ contract.");
      return;
    }
    if (invitedSellers.length !== activeInviteSlots.length || invitedSellers.length < RFQ_MIN_SELLERS || invitedSellers.length > RFQ_MAX_SELLERS) {
      setOpenError(`Enter valid EVM addresses for all ${activeInviteSlots.length} selected supplier slots.`);
      return;
    }
    const uniq = new Set(invitedSellers.map((a) => a.toLowerCase()));
    if (uniq.size !== invitedSellers.length) {
      setOpenError("Invited supplier addresses must be distinct.");
      return;
    }
    const orderId = orderIdInput.trim();
    const desc = serviceDescInput.trim();
    if (!orderId || !desc) {
      setOpenError("Order ID and service description are required.");
      return;
    }
    if (pricingMode === "second_price") {
      if (operatorBlockedSecondPrice) {
        setOpenError("Owner policy forbids operator second-price RFQs; switch to first-price or ask the owner to enable it.");
        return;
      }
      if (!secondPriceAcknowledged) {
        setOpenError("Please check the second-price privacy disclosure box before opening a second-price auction.");
        return;
      }
    }
    const qw = Number(quoteWindowSec);
    const sw = Number(settleWindowSec);
    if (!Number.isInteger(qw) || qw < 30 || qw > 86_400) {
      setOpenError("Quote window must be between 30 and 86,400 seconds.");
      return;
    }
    if (!Number.isInteger(sw) || sw < 60 || sw > 604_800) {
      setOpenError("Settlement window must be between 60 and 604,800 seconds.");
      return;
    }

    const orderRef = orderRefOf(orderId);
    const specHash = hashRfqSpec(desc);
    const pendingId = `open-${selectedRfq}-${orderRef}`;
    let submittedHash: string | null = null;

    const opened = await openRunner.run(async (ctl) => {
      try {
        await assertVerifiedBrowserRfq(selectedRfq, isOwner ? { expectedOwner: account } : undefined);
        // Always fetch fresh chain block timestamp right before opening so backgrounded tabs never send stale deadlines.
        const latestBlock = await publicClient().getBlock({ blockTag: "latest" });
        const now = Number(latestBlock.timestamp);
        const deadline = now + qw;
        const settleBy = deadline + sw;
        const client = isOwner
          ? await rfqOwnerClient(walletClient, selectedRfq, ctl, "open sealed RFQ")
          : await rfqOperatorClient(walletClient, selectedRfq, ctl, "open sealed RFQ");
        const res = await client.openRfq(
          { sellers: invitedSellers, deadline, settleBy, pricing: pricingMode, specHash, orderRef },
          {
            onSubmitted: (hash) => {
              submittedHash = hash;
              // Persist public order metadata on submission so browser refresh preserves orderId + description.
              saveOrderMeta(account, {
                rfqAddress: selectedRfq,
                orderId,
                orderRef,
                specHash,
                serviceDescription: desc,
                createdAt: Date.now(),
              });
              setPendingTxs(
                upsertPendingTx(
                  account,
                  {
                    id: pendingId,
                    chainId: CHAIN_ID,
                    rfqAddress: selectedRfq,
                    account,
                    action: "open_rfq",
                    orderRef,
                    txHash: hash,
                    createdAt: Date.now(),
                    status: "submitted",
                  },
                  selectedRfq,
                ),
              );
            },
          },
        );
        saveOrderMeta(account, {
          rfqAddress: selectedRfq,
          rfqId: res.rfqId.toString(),
          orderId,
          orderRef,
          specHash,
          serviceDescription: desc,
          createdAt: Date.now(),
        });
        setPendingTxs(removePendingTx(account, pendingId, selectedRfq));
        return res;
      } catch (e) {
        if (!submittedHash || e instanceof ContractRevertError) {
          setPendingTxs(removePendingTx(account, pendingId, selectedRfq));
        }
        throw e;
      }
    });
    if (opened) {
      setOrderIdInput(`order-${currentEpochMs().toString(36)}`);
      refreshAll();
    } else if (submittedHash) {
      refreshAll();
    }
  }

  async function handleReconcilePending(tx: PendingRfqTx, manual = false) {
    if (!tx.txHash) {
      if (pendingCreate(tx)) return;
      setPendingTxs(removePendingTx(account, tx.id, selectedRfq));
      return;
    }
    const rec = await recoverBrowserRfqTx(tx.txHash, tx.rfqAddress, ADDRESSES.stipend);
    if (!isAddressEqual(selectedRfqRef.current, tx.rfqAddress)) return;
    if (pendingCreate(tx)) {
      const current = loadPendingTxs(account, tx.rfqAddress);
      const row = current.find((item) => item.id === tx.id);
      if (!row || !pendingCreate(row) || (manual ? row.txHash || row.status !== "awaiting_signature" : row.txHash !== tx.txHash)) {
        setPendingTxs(current);
        setAllowanceCheckpoint(loadAllowanceCheckpoint(account, tx.rfqAddress));
        setSetupError("Allowance transaction changed. Review its latest status before continuing.");
        return;
      }
    }
    if (manual && rec.state !== "confirmed") {
      setSetupError("Enter a confirmed allowance creation hash. This attempt remains locked.");
      return;
    }
    if (pendingCreate(tx) && rec.state === "confirmed") {
      const event = parseEventLogs({ abi: stipendAbi, eventName: "AllowanceCreated", logs: rec.receipt.logs })
        .find((l) => isAddressEqual(l.address, ADDRESSES.stipend) &&
          isAddressEqual(l.args.owner, account) && isAddressEqual(l.args.agent, tx.rfqAddress));
      if (!event) {
        setSetupError("No matching AllowanceCreated event. Keep this transaction pending and verify the receipt.");
        return;
      }
      const saved = loadAllowanceCheckpoint(account, tx.rfqAddress);
      if (saved?.allowanceId && saved.allowanceId !== event.args.id.toString()) {
        setSetupError("Another allowance needs recovery first.");
        return;
      }
      const recovered: AllowanceSetupCheckpoint = {
        account, rfqAddress: tx.rfqAddress, allowanceId: event.args.id.toString(),
        authorizedDone: true, allowanceCreatedDone: true,
        enableTripwire: saved?.enableTripwire ?? true, tripwireDone: false,
        bindDone: false, lastFailedStep: null, updatedAt: currentEpochMs(),
      };
      if (contractState?.allowanceId !== event.args.id) {
        saveAllowanceCheckpoint(account, recovered);
        if (loadAllowanceCheckpoint(account, tx.rfqAddress)?.allowanceId !== recovered.allowanceId) {
          setSetupError("Recovery storage unavailable. Check again before retrying.");
          return;
        }
        setAllowanceCheckpoint(recovered);
      }
    }
    setRecoveryResults((prev) => ({ ...prev, [tx.id]: rec }));
    if (rec.state === "confirmed" || rec.state === "reverted") {
      // If a deploy_rfq tx confirmed, also remember the deployed contract address!
      if (tx.action === "deploy_rfq" && rec.state === "confirmed" && rec.receipt.contractAddress) {
        const deployedAddr = getAddress(rec.receipt.contractAddress);
        setSavedAddresses(rememberRfqAddress(account, deployedAddr));
      }
      setPendingTxs(
        upsertPendingTx(
          account,
          {
            ...tx,
            status: rec.state === "confirmed" ? "confirmed" : "failed",
          },
          selectedRfq,
        ),
      );
      refreshAll();
    }
  }

  const unresolvedPending = pendingTxs.filter(
    (t) => isAddressEqual(t.rfqAddress, selectedRfq) && (t.status === "submitted" || t.status === "awaiting_signature"),
  );
  const resolvedPending = pendingTxs.filter(
    (t) => isAddressEqual(t.rfqAddress, selectedRfq) && (t.status === "confirmed" || t.status === "failed") && Boolean(recoveryResults[t.id]),
  );

  const boundAllowance = snapshot.data?.boundAllowance ?? null;
  const boundExpired = Boolean(boundAllowance && snapshot.data && snapshot.data.chainNow >= boundAllowance.expiry);

  return (
    <div className="mt-6 space-y-6">
      <FheBanner />

      {/* Pending tx recovery banner (handles browser refresh during multi-step tx) */}
      {(unresolvedPending.length > 0 || resolvedPending.length > 0) && (
        <Card className="border-brass/40 bg-brass-wash/50 p-4">
          <Badge tone="brass">Transaction recovery</Badge>
          <p className="mt-1 text-[13.5px] text-ink">
            {unresolvedPending.length > 0
              ? `${unresolvedPending.length} interrupted transaction(s) recorded for this wallet and contract. Reconcile before retrying.`
              : "Reconciled transaction verdict:"}
          </p>
          <ul className="mt-3 space-y-2 text-[12.5px]">
            {[...unresolvedPending, ...resolvedPending].map((tx) => {
              const rec = recoveryResults[tx.id];
              return (
                <li key={tx.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-card px-3 py-2">
                  <div>
                    <span className="font-mono font-medium">{tx.action}</span>
                    {tx.rfqId && <span className="ml-2 text-muted">RFQ #{tx.rfqId}</span>}
                    {tx.note && <span className="ml-2 text-muted">({tx.note})</span>}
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
                      <Button variant="outline" size="sm" onClick={() => void handleReconcilePending(tx)}>
                        Check on chain
                      </Button>
                    )}
                    {pendingCreate(tx) && !tx.txHash && (
                      <Button size="sm" variant="outline" disabled={setupRunner.busy} onClick={() => {
                        const hash = window.prompt("Paste the createAllowance transaction hash from your wallet.");
                        if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) return;
                        void handleReconcilePending({ ...tx, txHash: hash as `0x${string}`, status: "submitted" }, true);
                      }}>Recover wallet hash</Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pendingCreate(tx) && (Boolean(tx.txHash) || setupRunner.busy)}
                      onClick={() => {
                        if (pendingCreate(tx) && !window.confirm("Only clear if your wallet rejected the request and no transaction was sent. Confirm no transaction exists?")) return;
                        if (pendingCreate(tx)) {
                          const current = loadPendingTxs(account, selectedRfq);
                          const row = current.find((item) => item.id === tx.id);
                          if (!row || row.txHash || row.status !== "awaiting_signature") {
                            setPendingTxs(current);
                            setAllowanceCheckpoint(loadAllowanceCheckpoint(account, selectedRfq));
                            return;
                          }
                        }
                        setPendingTxs(removePendingTx(account, tx.id, selectedRfq));
                      }}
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

      {/* Contract selector & Owner Deployment */}
      <Card className="p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <Eyebrow>1. Active StipendRFQ Contract</Eyebrow>
            <h2 className="mt-1 font-display text-2xl font-medium">Owner-bound procurement instance</h2>
            <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[13.5px] text-ink-2">
              <span>
                Connected as <AddressLink address={account} />.
              </span>
              <Badge tone={verificationBadge.tone} data-testid="rfq-verification-badge">
                {verificationBadge.label}
              </Badge>
              {contractState ? (
                isOwner ? (
                  <Badge tone="moss">You are the owner</Badge>
                ) : isOperator ? (
                  <Badge tone="ink">You are the operator</Badge>
                ) : (
                  <Badge tone="brass">Read-only viewer (owner is {shortHex(contractState.owner)})</Badge>
                )
              ) : null}
            </p>
          </div>
        </div>

        {/* Select existing / reference / custom RFQ contract */}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => selectRfq(ADDRESSES.rfq)}
            className={cx(
              "rounded-full border px-3 py-1.5 font-mono text-[12px]",
              isReferenceContract ? "border-ink bg-ink text-paper" : "border-line-2 bg-paper text-ink-2 hover:text-ink",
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
                  My RFQ {shortHex(a)}
                </button>
                <button
                  type="button"
                  aria-label={`Remove saved contract ${a}`}
                  onClick={() => {
                    const next = forgetRfqAddress(account, a);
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
              const trimmed = customAddrInput.trim();
              if (!isAddress(trimmed)) {
                setCustomAddrError("Enter a valid 0x EVM address.");
                return;
              }
              setCustomAddrError(null);
              const c = getAddress(trimmed);
              selectRfq(c, { persistWhenVerified: true });
              setCustomAddrInput("");
            }}
          >
            <input
              aria-label="Load custom StipendRFQ address"
              aria-invalid={Boolean(customAddrError)}
              placeholder="Load 0x… StipendRFQ"
              value={customAddrInput}
              onChange={(e) => {
                setCustomAddrInput(e.target.value);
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

        {/* Deploy own StipendRFQ */}
        <div className="mt-5 grid gap-4 rounded-xl border border-line bg-paper/60 p-4 md:grid-cols-[1fr_auto] md:items-end">
          <Field
            label="Deploy your own dedicated StipendRFQ (optional AI operator address)"
            htmlFor="deploy-op"
            hint="Leave blank to operate with your own wallet first; you can assign or rotate a dedicated AI operator below."
          >
            <input
              id="deploy-op"
              placeholder="Optional operator 0x… (leave blank for none)"
              value={deployOperatorInput}
              onChange={(e) => setDeployOperatorInput(e.target.value)}
              className={cx(inputClass, "font-mono text-[13px]")}
            />
          </Field>
          <Button variant="ink" busy={setupRunner.busy} disabled={setupRunner.busy} onClick={handleDeployOwnRfq}>
            Deploy my StipendRFQ
          </Button>
        </div>

        {/* Active contract state & Owner setup controls */}
        {snapshot.isPending ? (
          <p className="mt-4 text-sm text-muted" data-testid="rfq-verification-alert">
            Verifying StipendRFQ runtime bytecode and reading state on BSC Testnet…
          </p>
        ) : snapshot.isError ? (
          <div role="alert" data-testid="rfq-verification-alert" className="mt-4 rounded-xl border border-brass/40 bg-brass-wash/60 p-4 text-[13px] text-ink">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold text-brass">Verification unavailable (failing closed)</p>
              <Button variant="outline" size="sm" onClick={() => refreshAll()}>
                Retry verification
              </Button>
            </div>
            <p className="mt-1 text-ink-2">
              Could not verify StipendRFQ at {selectedRfq}: {errorMessage(snapshot.error)}. Sensitive financial operations remain disabled.
            </p>
          </div>
        ) : !isVerifiedContract || !contractState ? (
          <div
            role="alert"
            data-testid="rfq-verification-alert"
            className={cx(
              "mt-4 rounded-xl border p-4 text-[13px] text-ink",
              verificationBadge.tone === "brass"
                ? "border-brass/40 bg-brass-wash/60"
                : "border-seal/40 bg-seal-wash/60",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className={cx("font-semibold", verificationBadge.tone === "brass" ? "text-brass" : "text-seal-ink")}>
                {verificationBadge.label} — sensitive actions blocked
              </p>
              <Button variant="outline" size="sm" onClick={() => refreshAll()}>
                Retry verification
              </Button>
            </div>
            <p className="mt-1 text-ink-2">{verificationBadge.detail}</p>
          </div>
        ) : (
          <div className="mt-5 space-y-5">
            <dl className="grid gap-3 rounded-xl border border-line bg-card p-4 text-[13px] sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Bound Allowance</dt>
                <dd className="mt-1 font-mono font-medium">
                  {contractState.allowanceId === 0n ? (
                    <span className="text-brass">Unbound</span>
                  ) : (
                    <>
                      #{contractState.allowanceId.toString()} (epoch {contractState.bindingEpoch.toString()})
                    </>
                  )}
                </dd>
              </div>
              <div>
                <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Allowance Status</dt>
                <dd className="mt-1">
                  {boundAllowance ? (
                    boundAllowance.revoked ? (
                      <Badge tone="seal">Revoked</Badge>
                    ) : boundExpired ? (
                      <Badge tone="brass">Expired</Badge>
                    ) : boundAllowance.paused ? (
                      <Badge tone="brass">Paused</Badge>
                    ) : (
                      <Badge tone="moss">Active</Badge>
                    )
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </dd>
              </div>
              <div>
                <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Quorum &amp; Pricing Policy</dt>
                <dd className="mt-1 text-ink">
                  minQuotes = {contractState.minQuotes} · op 2nd-price:{" "}
                  <strong>{contractState.operatorMaySecondPrice ? "ON" : "OFF (default)"}</strong>
                </dd>
              </div>
              <div>
                <dt className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">Operator</dt>
                <dd className="mt-1">
                  {contractState.operator === zeroAddress ? (
                    <span className="text-muted">None (owner only)</span>
                  ) : (
                    <AddressLink address={contractState.operator} />
                  )}
                </dd>
              </div>
            </dl>

            {/* Owner-only setup controls */}
            {isOwner && (
              <div className="grid gap-4 lg:grid-cols-2">
                {/* Allowance binding */}
                <div className="rounded-xl border border-line bg-paper/50 p-4">
                  <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-seal">
                    <SealGlyph className="mr-1 inline size-3" /> Encrypted Allowance Binding
                  </p>
                  <p className="mt-1 text-[12.5px] text-ink-2">
                    Creates a Stipend allowance with <code className="font-mono">agent = {shortHex(selectedRfq)}</code> and binds it.
                  </p>
                  <div className="mt-3 grid grid-cols-2 gap-2.5">
                    <Field label={`Per-tx cap (${TOKEN_SYMBOL})`} htmlFor="rfq-pertx">
                      <input id="rfq-pertx" inputMode="decimal" value={perTxCapInput} onChange={(e) => setPerTxCapInput(e.target.value)} className={inputClass} />
                    </Field>
                    <Field label={`Period cap (${TOKEN_SYMBOL})`} htmlFor="rfq-period">
                      <input id="rfq-period" inputMode="decimal" value={periodCapInput} onChange={(e) => setPeriodCapInput(e.target.value)} className={inputClass} />
                    </Field>
                  </div>
                  <label className="mt-2.5 flex items-center gap-2 text-[12.5px] text-ink-2">
                    <input type="checkbox" checked={enableTripwire} onChange={(e) => setEnableTripwire(e.target.checked)} />
                    Enable encrypted tripwire (locks period after first cap refusal)
                  </label>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <Button
                      variant="seal"
                      size="sm"
                      busy={setupRunner.busy || rebindScanning}
                      disabled={
                        setupRunner.busy ||
                        rebindScanning ||
                        creationBlocked || Boolean(unresolvedCheckpoint) ||
                        fheState.phase === "loading" ||
                        fheState.phase === "warming"
                      }
                      onClick={handleCreateAndBindAllowance}
                      data-testid="create-bind-allowance-btn"
                    >
                      {fheState.phase === "loading" || fheState.phase === "warming"
                        ? "Warming up FHE…"
                        : rebindScanning
                          ? "Scanning active RFQs…"
                          : recoveryPrompt
                            ? `Resume #${recoveryPrompt.allowanceId} below`
                            : contractState.allowanceId > 0n
                              ? "Create & rebind allowance"
                              : "Create & bind allowance"}
                    </Button>
                    <div className="flex items-center gap-1.5">
                      <input
                        aria-label="Bind existing allowance ID"
                        placeholder={
                          eligibleAllowances.length > 0
                            ? `ID (e.g. ${eligibleAllowances[0]!.id})`
                            : "Existing allowance ID"
                        }
                        value={bindExistingIdInput}
                        onChange={(e) => setBindExistingIdInput(e.target.value)}
                        className={cx(inputClass, "h-8 w-36 font-mono text-[12px]")}
                      />
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={setupRunner.busy || rebindScanning}
                        onClick={handleBindExistingAllowance}
                        data-testid="bind-existing-allowance-btn"
                      >
                        Bind ID
                      </Button>
                    </div>
                  </div>

                  {/* Active open RFQ count status from full non-truncated scan (M-03) */}
                  {activeRfqScanQuery.data && (
                    <p className="mt-2 text-[11.5px] text-muted" data-testid="active-rfq-scan-summary">
                      Full RFQ scan ({activeRfqScanQuery.data.scannedCount}/{activeRfqScanQuery.data.totalRfqs} checked
                      {activeRfqScanQuery.data.scanComplete ? "" : " · incomplete"}):{" "}
                      <strong className="text-ink">
                        {activeRfqScanQuery.data.activeRfqs.length} active open RFQ
                        {activeRfqScanQuery.data.activeRfqs.length === 1 ? "" : "s"}
                      </strong>{" "}
                      on epoch {contractState.bindingEpoch.toString()}
                      {activeRfqScanQuery.data.activeRfqs.length > 0 &&
                        ` (${activeRfqScanQuery.data.activeRfqs.map((r) => `#${r.rfqId.toString()}`).join(", ")})`}
                      .
                    </p>
                  )}

                  {/* Interrupted allowance setup recovery banner (M-03) — resumes without creating duplicate allowances */}
                  {recoveryPrompt?.allowanceId && (
                    <div
                      role="region"
                      aria-label="Interrupted allowance setup recovery"
                      data-testid="allowance-recovery-banner"
                      className="mt-3 rounded-lg border border-brass/45 bg-brass-wash/75 p-3 text-[12.5px] text-ink"
                    >
                      <p className="font-semibold text-brass">
                        Interrupted setup detected — Allowance #{recoveryPrompt.allowanceId} already exists on chain
                      </p>
                      <p className="mt-1 text-ink-2">
                        Completed: {recoveryPrompt.authorizedDone ? "✓ Token authorized · " : ""}
                        ✓ Allowance #{recoveryPrompt.allowanceId} created
                        {recoveryPrompt.enableTripwire
                          ? recoveryPrompt.tripwireDone
                            ? " · ✓ Tripwire enabled"
                            : " · ○ Tripwire pending"
                          : ""}
                        {" · ○ Bind to StipendRFQ pending."} Resuming will NOT create a duplicate allowance and will NOT revoke
                        previous allowances.
                      </p>
                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        <Button
                          variant="ink"
                          size="sm"
                          disabled={setupRunner.busy || rebindScanning}
                          onClick={() =>
                            void prepareOrExecuteBind({
                              type: "resume_checkpoint",
                              allowanceId: BigInt(recoveryPrompt.allowanceId!),
                            })
                          }
                          data-testid="resume-allowance-setup-btn"
                        >
                          Resume setup for Allowance #{recoveryPrompt.allowanceId}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={setupRunner.busy || rebindScanning}
                          onClick={() => {
                            clearAllowanceCheckpoint(account, selectedRfq);
                            setAllowanceCheckpoint(null);
                            if (pendingRebind?.action.type === "resume_checkpoint") setPendingRebind(null);
                          }}
                          data-testid="dismiss-allowance-setup-btn"
                        >
                          Dismiss
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Prominent Allowance Rebind Impact & Confirmation Panel (M-03) */}
                  {pendingRebind && (
                    <div
                      role="region"
                      aria-live="polite"
                      aria-label="Confirm allowance rebinding impact"
                      data-testid="rebind-confirmation-panel"
                      className="mt-3 space-y-2.5 rounded-xl border border-seal/45 bg-seal-wash/75 p-3.5 text-[12.5px] text-ink"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="font-semibold text-seal-ink">
                          {pendingRebind.impact.kind === "rebind_same_id"
                            ? `Warning: Allowance #${pendingRebind.currentAllowanceId.toString()} is already bound (same-ID rebind)`
                            : pendingRebind.impact.kind === "first_bind"
                              ? "Warning: Confirm binding (active RFQ scan incomplete)"
                              : `Warning: Rebinding invalidates epoch ${pendingRebind.currentBindingEpoch.toString()} (next epoch ${pendingRebind.impact.nextBindingEpoch.toString()})`}
                        </p>
                        <Badge tone={pendingRebind.impact.scanComplete ? "seal" : "brass"}>
                          {pendingRebind.impact.scanComplete
                            ? `${pendingRebind.impact.affectedCount} active RFQ${pendingRebind.impact.affectedCount === 1 ? "" : "s"} affected`
                            : `≥ ${pendingRebind.impact.affectedCount} active RFQ${pendingRebind.impact.affectedCount === 1 ? "" : "s"} · scan incomplete`}
                        </Badge>
                      </div>

                      {!pendingRebind.impact.scanComplete && (
                        <p
                          role="alert"
                          className="rounded-lg border border-brass/50 bg-brass-wash px-3 py-1.5 text-[12px] font-medium text-brass"
                        >
                          Warning: Full RFQ scan encountered RPC errors; additional open auctions may exist beyond those listed below.
                        </p>
                      )}

                      {pendingRebind.impact.affectedRfqs.length > 0 && (
                        <p className="font-mono text-[11.5px] text-seal-ink" data-testid="rebind-affected-rfqs">
                          Affected open RFQs:{" "}
                          {pendingRebind.impact.affectedRfqs
                            .map((r) => `#${r.rfqId.toString()} (${r.quoteCount} ${r.quoteCount === 1 ? "quote" : "quotes"})`)
                            .join(", ")}
                        </p>
                      )}

                      <ul className="list-disc space-y-1 pl-5 text-ink-2">
                        {pendingRebind.impact.consequences.map((c) => (
                          <li key={c}>{c}</li>
                        ))}
                      </ul>

                      {pendingRebindValidity && !pendingRebindValidity.valid && (
                        <p
                          role="alert"
                          data-testid="rebind-stale-warning"
                          className="rounded-lg border border-brass/50 bg-brass-wash px-3 py-2 font-medium text-brass"
                        >
                          Confirmation invalidated: {pendingRebindValidity.reason}
                        </p>
                      )}

                      {pendingRebind.impact.sameIdBlockedByDefault && (
                        <label className="flex items-start gap-2 rounded-lg border border-seal/30 bg-card/80 p-2.5 text-[12px] text-ink">
                          <input
                            type="checkbox"
                            checked={pendingRebind.sameIdOptIn}
                            onChange={(e) =>
                              setPendingRebind((prev) => (prev ? { ...prev, sameIdOptIn: e.target.checked } : null))
                            }
                            data-testid="rebind-same-id-optin"
                          />
                          <span>
                            I intentionally want to rebind the same allowance #{pendingRebind.currentAllowanceId.toString()} and
                            understand this still increments <code className="font-mono">bindingEpoch</code> and invalidates open
                            RFQs.
                          </span>
                        </label>
                      )}

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <Button
                          variant="seal"
                          size="sm"
                          disabled={!canConfirmPendingRebind || setupRunner.busy}
                          onClick={() => void handleConfirmPendingRebind()}
                          data-testid="confirm-rebind-btn"
                        >
                          {pendingRebind.action.type === "resume_checkpoint"
                            ? `Confirm & resume binding #${pendingRebind.action.allowanceId.toString()}`
                            : pendingRebind.impact.kind === "first_bind"
                              ? "Confirm & sign bind"
                              : "Confirm & sign rebind"}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={setupRunner.busy}
                          onClick={() => setPendingRebind(null)}
                          data-testid="cancel-rebind-btn"
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Owner Operator Management (setOperator) */}
                  <div className="mt-4 border-t border-line pt-3">
                    <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-ink-2">
                      AI Operator Key (<code className="normal-case">setOperator</code>)
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <input
                        aria-label="New operator address"
                        placeholder="0x… dedicated AI operator"
                        value={setOperatorInput}
                        onChange={(e) => setSetOperatorInput(e.target.value)}
                        className={cx(inputClass, "h-8 min-w-[200px] flex-1 font-mono text-[12px]")}
                      />
                      <Button variant="outline" size="sm" disabled={setupRunner.busy} onClick={() => void handleSetOperator(false)}>
                        Set operator
                      </Button>
                      {contractState.operator !== zeroAddress && (
                        <Button variant="ghost" size="sm" disabled={setupRunner.busy} onClick={() => void handleSetOperator(true)}>
                          Clear
                        </Button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Seller approval + policy */}
                <div className="rounded-xl border border-line bg-paper/50 p-4">
                  <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-ink-2">Approved Suppliers (max 3) &amp; Policy</p>
                  <p className="mt-1 text-[12px] text-muted">
                    Revoking a supplier increments its <code className="font-mono">sellerEpoch</code>, blocking it from quoting or settling open RFQs.
                  </p>
                  <div className="mt-2.5 space-y-2">
                    {sellerInputs.map((val, i) => {
                      const auth = providerApprovals.data?.[i];
                      return (
                        <div key={i} className="flex items-center gap-2">
                          <input
                            aria-label={`Seller ${i} address`}
                            placeholder={`Seller ${i} EVM address (0x…)`}
                            value={val}
                            onChange={(e) => {
                              const next = [...sellerInputs] as [string, string, string];
                              next[i] = e.target.value;
                              setSellerInputs(next);
                            }}
                            className={cx(inputClass, "h-9 flex-1 font-mono text-[12px]")}
                          />
                          {auth && (
                            <Badge tone={auth.approved ? "moss" : "neutral"} className="shrink-0">
                              {auth.approved ? `ep ${auth.epoch.toString()}` : "unapproved"}
                            </Badge>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button variant="outline" size="sm" disabled={setupRunner.busy} onClick={handleApproveSellers}>
                        Approve
                      </Button>
                      <Button variant="ghost" size="sm" disabled={setupRunner.busy} onClick={handleRevokeSellers}>
                        Revoke (bumps epoch)
                      </Button>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
                      <label htmlFor="min-quotes" className="text-muted">minQuotes</label>
                      <select
                        id="min-quotes"
                        value={effectiveMinQuotes}
                        onChange={(e) =>
                          setPolicyDraft({
                            rfq: selectedRfq,
                            minQuotes: e.target.value,
                            allowOpSecondPrice: effectiveAllowOpSecondPrice,
                          })
                        }
                        className="h-8 rounded-lg border border-line-2 bg-white px-2 text-[12.5px]"
                      >
                        <option value="1">1</option>
                        <option value="2">2 (recommended)</option>
                        <option value="3">3</option>
                      </select>
                      <label className="flex items-center gap-1.5 text-ink-2">
                        <input
                          type="checkbox"
                          checked={effectiveAllowOpSecondPrice}
                          onChange={(e) =>
                            setPolicyDraft({
                              rfq: selectedRfq,
                              minQuotes: effectiveMinQuotes,
                              allowOpSecondPrice: e.target.checked,
                            })
                          }
                        />
                        Op 2nd-price
                      </label>
                      <Button variant="outline" size="sm" disabled={setupRunner.busy} onClick={handleUpdatePolicy}>
                        Save policy
                      </Button>
                    </div>
                  </div>
                  <div className="mt-3 border-t border-line pt-2.5">
                    <Button variant="ghost" size="sm" disabled={setupRunner.busy} onClick={handleRecoverStray}>
                      Recover stray escrow balance
                    </Button>
                  </div>
                </div>
              </div>
            )}

          </div>
        )}
        <RunSteps steps={setupRunner.steps} error={setupError ?? setupRunner.error} />
      </Card>

      {/* New Procurement Request Form (Visible to BOTH Owner AND Operator, with explicit Provider Selection!) */}
      {contractState && (isOwner || isOperator) && (
        <Card className="p-6">
          <Eyebrow>2. New Confidential Procurement Request</Eyebrow>
          <h2 className="mt-1 font-display text-2xl font-medium">Open a sealed auction (RFQ)</h2>
          <p className="mt-1 text-[13.5px] text-ink-2">
            Only the hash of your service description (<code className="font-mono text-[12px]">specHash</code>) and idempotency key (
            <code className="font-mono text-[12px]">orderRef</code>) go on chain. Your spending caps and all seller quotes remain encrypted.
          </p>

          <div className="mt-4 flex flex-wrap gap-2">
            {SERVICE_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => setServiceDescInput(preset.description)}
                className="rounded-full border border-line-2 bg-paper px-3 py-1 text-[12px] text-ink-2 hover:border-ink hover:text-ink"
              >
                {preset.label}
              </button>
            ))}
          </div>

          {/* Explicit Provider Selection in Tie-Priority Order (works for BOTH Owner and Operator!) */}
          <fieldset className="mt-4 rounded-xl border border-line bg-paper/60 p-4">
            <legend className="px-1 font-mono text-[11px] uppercase tracking-[0.14em] text-muted">
              Invited suppliers (2–3 approved wallets, tie-priority order)
            </legend>
            <div className="mt-2 space-y-2">
              {([0, 1, 2] as const).map((slot) => {
                const disabledSlot = slot === 2 && !includeSlot2;
                const auth = providerApprovals.data?.[slot];
                return (
                  <div key={slot} className="flex flex-wrap items-center gap-2">
                    <span className="w-16 shrink-0 font-mono text-[11.5px] text-muted">
                      {slot === 2 ? (
                        <label className="flex items-center gap-1">
                          <input
                            type="checkbox"
                            checked={includeSlot2}
                            onChange={(e) => setIncludeSlot2(e.target.checked)}
                          />
                          Slot 2
                        </label>
                      ) : (
                        `Slot ${slot}`
                      )}
                    </span>
                    <input
                      aria-label={`Invited supplier slot ${slot}`}
                      disabled={disabledSlot}
                      placeholder={`Supplier ${slot} EVM address (0x…)`}
                      value={sellerInputs[slot]}
                      onChange={(e) => {
                        const next = [...sellerInputs] as [string, string, string];
                        next[slot] = e.target.value;
                        setSellerInputs(next);
                      }}
                      className={cx(inputClass, "h-9 min-w-[220px] flex-1 font-mono text-[12px] disabled:opacity-50")}
                    />
                    {!disabledSlot && auth && (
                      <Badge tone={auth.approved ? "moss" : "brass"} className="shrink-0">
                        {auth.approved ? "Approved on chain" : "Not approved"}
                      </Badge>
                    )}
                  </div>
                );
              })}
            </div>
          </fieldset>

          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <Field label="Idempotent Order ID" htmlFor="order-id" hint="Hashed to bytes32 orderRef; prevents duplicate orders.">
              <input id="order-id" value={orderIdInput} onChange={(e) => setOrderIdInput(e.target.value)} className={cx(inputClass, "font-mono text-[13px]")} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Quote window (sec)" htmlFor="quote-win">
                <input id="quote-win" inputMode="numeric" value={quoteWindowSec} onChange={(e) => setQuoteWindowSec(e.target.value)} className={inputClass} />
              </Field>
              <Field label="Settle window (sec)" htmlFor="settle-win">
                <input id="settle-win" inputMode="numeric" value={settleWindowSec} onChange={(e) => setSettleWindowSec(e.target.value)} className={inputClass} />
              </Field>
            </div>
          </div>

          <Field label="Service description" htmlFor="service-desc" className="mt-4">
            <textarea
              id="service-desc"
              rows={2}
              maxLength={1000}
              value={serviceDescInput}
              onChange={(e) => setServiceDescInput(e.target.value)}
              className="w-full rounded-lg border border-line-2 bg-white p-3 text-sm text-ink focus:border-ink focus:outline-none focus-visible:outline-2 focus-visible:outline-seal"
            />
          </Field>

          {/* Pricing mode selection: First-price default, Second-price explicit informed choice */}
          <fieldset className="mt-4 rounded-xl border border-line bg-paper/60 p-4">
            <legend className="px-1 font-mono text-[11px] uppercase tracking-[0.14em] text-muted">Auction pricing rule</legend>
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <label className={cx("cursor-pointer rounded-lg border p-3 text-[13px]", pricingMode === "first_price" ? "border-ink bg-card" : "border-line bg-paper")}>
                <div className="flex items-center gap-2 font-semibold text-ink">
                  <input
                    type="radio"
                    name="pricing"
                    checked={pricingMode === "first_price"}
                    onChange={() => setPricingMode("first_price")}
                  />
                  First-price (Default · Recommended)
                </div>
                <p className="mt-1 text-[12px] text-ink-2">
                  Lowest bidder wins and receives its own quote. Never leaks a rival&apos;s exact quote through the winner&apos;s payout.
                </p>
              </label>

              <label
                className={cx(
                  "rounded-lg border p-3 text-[13px]",
                  operatorBlockedSecondPrice ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                  pricingMode === "second_price" ? "border-seal bg-card" : "border-line bg-paper",
                )}
              >
                <div className="flex items-center gap-2 font-semibold text-ink">
                  <input
                    type="radio"
                    name="pricing"
                    disabled={operatorBlockedSecondPrice}
                    checked={pricingMode === "second_price"}
                    onChange={() => setPricingMode("second_price")}
                  />
                  Second-price (Vickrey · Explicit Opt-In)
                </div>
                <p className="mt-1 text-[12px] text-ink-2">
                  {operatorBlockedSecondPrice
                    ? "Disabled by owner policy (operatorMaySecondPrice is OFF). Only the owner can enable operator second-price RFQs."
                    : "Lowest bidder wins and clears at the second-lowest quote (requires ≥ 2 quotes). Paid winner learns the second-lowest floored quote from its own payout."}
                </p>
              </label>
            </div>
            {pricingMode === "second_price" && !operatorBlockedSecondPrice && (
              <label className="mt-3 flex items-start gap-2 text-[12.5px] text-brass">
                <input
                  type="checkbox"
                  checked={secondPriceAcknowledged}
                  onChange={(e) => setSecondPriceAcknowledged(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  I understand second-price settlement lets the paid winner learn the second-lowest floored quote (and at the 1-unit price
                  floor, original quotes of 0 or 1 are indistinguishable).
                </span>
              </label>
            )}
          </fieldset>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-[12.5px] text-muted">
              Selected suppliers: {invitedSellers.length} of {activeInviteSlots.length} valid addresses.
            </p>
            <Button
              variant="seal"
              busy={openRunner.busy}
              disabled={openRunner.busy || contractState.allowanceId === 0n}
              onClick={handleOpenRfq}
            >
              Open confidential RFQ
            </Button>
          </div>
          <RunSteps steps={openRunner.steps} error={openError ?? openRunner.error} />
        </Card>
      )}

      {/* Procurement History & Live RFQ List */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <Eyebrow>3. Procurement History</Eyebrow>
            <h2 className="mt-1 font-display text-2xl font-medium">
              RFQs on <AddressLink address={selectedRfq} />
            </h2>
          </div>
          <Button variant="outline" size="sm" onClick={() => refreshAll()}>
            Refresh
          </Button>
        </div>

        {!isVerifiedContract || !contractState ? (
          <Card className="p-8 text-center text-sm text-muted">
            Procurement history is withheld until runtime bytecode verification succeeds for this address.
          </Card>
        ) : snapshot.data && snapshot.data.rfqs.length === 0 ? (
          <Card className="p-8 text-center text-sm text-muted">
            No RFQs opened on this contract yet. Bind an allowance, approve 2–3 suppliers, and open your first sealed RFQ above.
          </Card>
        ) : (
          snapshot.data?.rfqs.map((rec) => (
            <RfqDetailCard
              key={`${account}-${selectedRfq}-${rec.rfqId.toString()}`}
              account={account}
              walletClient={walletClient}
              contractState={contractState}
              record={rec}
              boundAllowance={snapshot.data.boundAllowance}
              boundViewers={snapshot.data.boundViewers}
              escrowAllowed={snapshot.data.escrowAllowed}
              chainNow={snapshot.data.chainNow}
              orderMeta={orderMetaByRef.get(rec.orderRef.toLowerCase())}
              orderStillHeld={snapshot.data.orderHolders[rec.orderRef.toLowerCase()] === rec.rfqId}
              hasPendingRecovery={unresolvedPending.some(
                (p) => isAddressEqual(p.rfqAddress, rec.rfqAddress) && p.rfqId === rec.rfqId.toString(),
              )}
              onChanged={() => refreshAll()}
            />
          ))
        )}
      </div>
    </div>
  );
}
