// Chain reads for the browser (public data only). Uses multicall for allowance lists and chunked eth_getLogs for
// history (the public RPC refuses ranges above 10k blocks). Reads fall back to other public RPCs (lib/transport.ts);
// log scans have a fallback of their own.
import { createPublicClient, parseAbiItem, parseEventLogs } from "viem";
import type { Address, Hex, Log, PublicClient } from "viem";
import { bscTestnet, confidentialTokenAbi, deployment, stipendAbi, stipendFaucetAbi } from "@stipend-protocol/sdk";
import { findViewerIds, viewerScanIds } from "./shared";
import { chainTransport, logsTransport } from "./transport";

let client: PublicClient | undefined;
export function publicClient(): PublicClient {
  client ??= createPublicClient({ chain: bscTestnet, transport: chainTransport() }) as PublicClient;
  return client;
}

let logs: PublicClient | undefined;
/** For eth_getLogs scans only (see lib/transport.ts). */
function logsClient(): PublicClient {
  logs ??= createPublicClient({ chain: bscTestnet, transport: logsTransport() }) as PublicClient;
  return logs;
}

/** A log scan failed after its retries: say so plainly instead of an RPC error dump. */
function scanError(what: string, e: unknown): Error {
  return new Error(`Could not read ${what} from the chain-97 RPC right now (${(e as Error)?.name ?? "error"}). Try again in a moment.`, { cause: e });
}

export interface AllowanceRow {
  readonly id: bigint;
  readonly owner: Address;
  readonly agent: Address;
  readonly periodStart: number;
  readonly expiry: number;
  readonly periodLength: number;
  readonly maxPaymentsPerPeriod: number;
  readonly paymentsInPeriod: number;
  readonly paused: boolean;
  readonly revoked: boolean;
  readonly allowlistEnabled: boolean;
  readonly periodElapsed: boolean;
  readonly handles: { perTxCap: Hex; periodCap: Hex; spentInPeriod: Hex; lifetimeSpent: Hex };
  readonly viewers: readonly Address[];
  /** `Stipend.getTripwireState`: on/off is public, `armed` is an encrypted boolean (zero handle if never turned on). */
  readonly tripwire: { readonly enabled: boolean; readonly armed: Hex };
}

const BATCH = 120;

/** Every allowance whose owner (or agent) matches, newest first. Allowance ids are sequential from 1. */
export async function listAllowances(filter: { owner?: Address; agent?: Address }): Promise<AllowanceRow[]> {
  const c = publicClient();
  const next = await c.readContract({ address: deployment.stipend, abi: stipendAbi, functionName: "nextAllowanceId" });
  const ids: bigint[] = [];
  for (let i = 1n; i < next; i++) ids.push(i);
  const matches: { id: bigint; info: Record<string, unknown> }[] = [];
  for (let i = 0; i < ids.length; i += BATCH) {
    const slice = ids.slice(i, i + BATCH);
    const res = await c.multicall({
      contracts: slice.map((id) => ({ address: deployment.stipend, abi: stipendAbi, functionName: "getAllowance", args: [id] }) as const),
      allowFailure: true,
    });
    res.forEach((r, j) => {
      if (r.status !== "success") return;
      const info = r.result as unknown as { owner: Address; agent: Address };
      if (filter.owner && info.owner.toLowerCase() !== filter.owner.toLowerCase()) return;
      if (filter.agent && info.agent.toLowerCase() !== filter.agent.toLowerCase()) return;
      matches.push({ id: slice[j]!, info: r.result as unknown as Record<string, unknown> });
    });
  }
  return loadRows(matches);
}

/** Allowances that list `viewer` among their viewers, newest first (see lib/shared.ts for the scan and its cost):
 *  `getViewers` for the newest VIEWER_SCAN_CAP ids, VIEWER_SCAN_BATCH per eth_call (`truncated`: older ids were not
 *  scanned), then the matches. Every id below `nextAllowanceId` exists, so any failed read fails the whole scan. */
export async function listSharedAllowances(viewer: Address): Promise<{ rows: AllowanceRow[]; truncated: boolean }> {
  const c = publicClient();
  const next = await c.readContract({ address: deployment.stipend, abi: stipendAbi, functionName: "nextAllowanceId" });
  const { ids, truncated } = viewerScanIds(next);
  const hits = await findViewerIds(ids, viewer, (slice) =>
    c.multicall({
      contracts: slice.map((id) => ({ address: deployment.stipend, abi: stipendAbi, functionName: "getViewers", args: [id] }) as const),
      allowFailure: false,
      batchSize: 0,
    }),
  );
  if (hits.length === 0) return { rows: [], truncated };
  const infos = await c.multicall({
    contracts: hits.map((id) => ({ address: deployment.stipend, abi: stipendAbi, functionName: "getAllowance", args: [id] }) as const),
    allowFailure: false,
  });
  return { rows: await loadRows(hits.map((id, k) => ({ id, info: infos[k] as unknown as Record<string, unknown> }))), truncated };
}

/** One allowance, freshly read (public fields, handles, viewers). */
export async function getAllowanceRow(id: bigint): Promise<AllowanceRow> {
  const info = await publicClient().readContract({ address: deployment.stipend, abi: stipendAbi, functionName: "getAllowance", args: [id] });
  const [row] = await loadRows([{ id, info: info as unknown as Record<string, unknown> }]);
  return row!;
}

/** Adds the encrypted handles and the viewers to allowances already read with `getAllowance`; newest first. */
async function loadRows(matches: { id: bigint; info: Record<string, unknown> }[]): Promise<AllowanceRow[]> {
  if (matches.length === 0) return [];
  const c = publicClient();
  const extra = await c.multicall({
    contracts: matches.flatMap((m) => [
      { address: deployment.stipend, abi: stipendAbi, functionName: "getEncryptedState", args: [m.id] } as const,
      { address: deployment.stipend, abi: stipendAbi, functionName: "getViewers", args: [m.id] } as const,
      { address: deployment.stipend, abi: stipendAbi, functionName: "getTripwireState", args: [m.id] } as const,
    ]),
    allowFailure: false,
  });
  return matches
    .map((m, k) => {
      const [perTxCap, periodCap, spentInPeriod, lifetimeSpent] = extra[3 * k] as readonly [Hex, Hex, Hex, Hex];
      const viewers = extra[3 * k + 1] as readonly Address[];
      const [tripwireEnabled, armed] = extra[3 * k + 2] as readonly [boolean, Hex];
      const i = m.info as unknown as {
        owner: Address; agent: Address; periodStart: number; expiry: number; periodLength: number; maxPaymentsPerPeriod: number;
        paymentsInPeriod: number; paused: boolean; revoked: boolean; allowlistEnabled: boolean; periodElapsed: boolean;
      };
      return {
        id: m.id,
        owner: i.owner,
        agent: i.agent,
        periodStart: Number(i.periodStart),
        expiry: Number(i.expiry),
        periodLength: Number(i.periodLength),
        maxPaymentsPerPeriod: Number(i.maxPaymentsPerPeriod),
        paymentsInPeriod: Number(i.paymentsInPeriod),
        paused: i.paused,
        revoked: i.revoked,
        allowlistEnabled: i.allowlistEnabled,
        periodElapsed: i.periodElapsed,
        handles: { perTxCap, periodCap, spentInPeriod, lifetimeSpent },
        viewers,
        tripwire: { enabled: tripwireEnabled, armed },
      };
    })
    .sort((a, b) => (a.id > b.id ? -1 : 1));
}

export async function isMerchantAllowed(id: bigint, merchant: Address): Promise<boolean> {
  return publicClient().readContract({ address: deployment.stipend, abi: stipendAbi, functionName: "isMerchantAllowed", args: [id, merchant] });
}

export interface FaucetStatus {
  readonly nextClaimAt: number;
  readonly amount: bigint;
}

export async function faucetStatus(account: Address): Promise<FaucetStatus> {
  const c = publicClient();
  const [next, amount] = await Promise.all([
    c.readContract({ address: deployment.stipendFaucet, abi: stipendFaucetAbi, functionName: "nextClaimAt", args: [account] }),
    c.readContract({ address: deployment.stipendFaucet, abi: stipendFaucetAbi, functionName: "amount" }),
  ]);
  return { nextClaimAt: Number(next), amount };
}

// ---- operator (cUSDCMock.setOperator) ----------------------------------------------------------------------------

const operatorSet = parseAbiItem("event OperatorSet(address indexed holder, address indexed operator, uint48 until)");
const untilKey = (owner: Address) => `stipend.operatorUntil.${owner.toLowerCase()}`;

/** Remembers the `until` of an operator grant made from this browser (public data: it is in the transaction). */
export function rememberOperatorUntil(owner: Address, until: number): void {
  try {
    localStorage.setItem(untilKey(owner), String(until));
  } catch {
    // storage unavailable
  }
}

export interface OperatorStatus {
  readonly active: boolean;
  /** Unix seconds, when known (granted from this browser, or found in the last ~5 h of blocks). */
  readonly until: number | undefined;
}

export async function operatorStatus(owner: Address): Promise<OperatorStatus> {
  const c = publicClient();
  const active = await c.readContract({ address: deployment.token, abi: confidentialTokenAbi, functionName: "isOperator", args: [owner, deployment.stipend] });
  let until: number | undefined;
  try {
    const v = localStorage.getItem(untilKey(owner));
    if (v) until = Number(v);
  } catch {
    // storage unavailable
  }
  if (until === undefined && active) {
    const head = await c.getBlockNumber();
    for (let to = head, i = 0; i < 4 && until === undefined; i++, to -= 9_000n) {
      const found = await logsClient()
        .getLogs({ address: deployment.token, event: operatorSet, args: { holder: owner, operator: deployment.stipend }, fromBlock: to - 8_999n, toBlock: to })
        .catch(() => []);
      const last = found.at(-1);
      if (last) until = Number(last.args.until);
    }
  }
  if (until !== undefined && until * 1000 < Date.now()) until = undefined;
  return { active, until: active ? until : undefined };
}

// ---- creation block and history ----------------------------------------------------------------------------------

const createdKey = (id: bigint) => `stipend.createdBlock.${deployment.stipend.toLowerCase()}.${id}`;

export function rememberCreatedBlock(id: bigint, block: bigint): void {
  try {
    localStorage.setItem(createdKey(id), block.toString());
  } catch {
    // storage unavailable
  }
}

/** The block that created allowance `id`: from this browser's memory, else a binary search on `nextAllowanceId` over
 *  historical state (about 23 eth_calls). */
export async function createdBlockOf(id: bigint): Promise<bigint> {
  try {
    const v = localStorage.getItem(createdKey(id));
    if (v) return BigInt(v);
  } catch {
    // storage unavailable
  }
  const c = publicClient();
  let lo = deployment.stipendDeployBlock;
  let hi = await c.getBlockNumber();
  const createdBy = async (b: bigint) =>
    (await c.readContract({ address: deployment.stipend, abi: stipendAbi, functionName: "nextAllowanceId", blockNumber: b })) > id;
  if (!(await createdBy(hi))) throw new Error(`allowance ${id} does not exist`);
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (await createdBy(mid)) hi = mid;
    else lo = mid + 1n;
  }
  rememberCreatedBlock(id, lo);
  return lo;
}

export interface PaymentRow {
  readonly allowanceId: bigint;
  readonly merchant: Address;
  readonly invoiceId: Hex;
  readonly transferred: Hex;
  readonly paymentIndex: number;
  readonly txHash: Hex;
  readonly blockNumber: bigint;
  readonly logIndex: number;
}

const paymentEvent = stipendAbi.find((x) => x.type === "event" && x.name === "Payment")!;

/** A week of blocks is about 150 ranges: 6 at a time take about 5 s. */
const SCAN_PARALLEL = 6;

/** Payment events of one allowance from its creation block, newest first. */
export async function listPayments(id: bigint, fromBlock?: bigint): Promise<PaymentRow[]> {
  const c = publicClient();
  // Finding the creation block needs historical state, which public nodes may have dropped: then scan from the deployment.
  const from = fromBlock ?? (await createdBlockOf(id).catch(() => deployment.stipendDeployBlock));
  const head = await c.getBlockNumber();
  const ranges: [bigint, bigint][] = [];
  for (let a = from; a <= head; a += 9_000n) ranges.push([a, a + 8_999n > head ? head : a + 8_999n]);
  const rows: PaymentRow[] = [];
  const scanner = logsClient();
  for (let i = 0; i < ranges.length; i += SCAN_PARALLEL) {
    const batch = await Promise.all(
      ranges.slice(i, i + SCAN_PARALLEL).map(([a, b]) =>
        scanner.getLogs({ address: deployment.stipend, event: paymentEvent as never, args: { id } as never, fromBlock: a, toBlock: b }) as Promise<Log[]>,
      ),
    ).catch((e: unknown) => {
      throw scanError("the payment history", e);
    });
    for (const logs of batch) {
      for (const l of parseEventLogs({ abi: stipendAbi, eventName: "Payment", logs })) {
        rows.push({
          allowanceId: l.args.id,
          merchant: l.args.merchant,
          invoiceId: l.args.invoiceId,
          transferred: l.args.transferred,
          paymentIndex: Number(l.args.paymentIndex),
          txHash: l.transactionHash,
          blockNumber: l.blockNumber,
          logIndex: l.logIndex,
        });
      }
    }
  }
  return rows.sort((a, b) => (a.blockNumber === b.blockNumber ? b.logIndex - a.logIndex : a.blockNumber > b.blockNumber ? -1 : 1));
}

export async function confidentialBalanceHandle(account: Address): Promise<Hex> {
  return publicClient().readContract({ address: deployment.token, abi: confidentialTokenAbi, functionName: "confidentialBalanceOf", args: [account] });
}

export const ZERO_HANDLE = `0x${"00".repeat(32)}` as Hex;
