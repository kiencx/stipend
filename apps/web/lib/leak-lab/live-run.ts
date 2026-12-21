// Leak Lab's live run, in the browser. The visitor's wallet signs ONE transaction: it funds a throwaway owner key made
// in this tab. Everything else is signed locally by two throwaway keys (the owner and its agent), so the run needs no
// further prompt and no server signer:
//   setup   owner mints USDCMock and approves the agent for 50 (public column); owner claims test cUSDC, authorizes
//           Stipend for one day and creates an allowance with the same 50 cap, encrypted (Stipend column)
//   public  the seller bot (server) reads allowance()/balanceOf(), quotes; the agent pays with transferFrom
//   stipend the seller bot reads the allowance, is refused decryption, quotes; the agent pays through Stipend; the seller
//           verifies and decrypts what it received
//   sweep   what is left of the gas goes back to the visitor's wallet
// The recorded run on the page was made by this same code (e2e/leak-lab-live.spec.ts with LEAK_LAB_RECORD=1).
import { createWalletClient, parseAbi, parseEther, parseEventLogs } from "viem";
import type { Address, Hex, WalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bscTestnet, deployment, withoutSecret } from "@stipend-protocol/sdk";
import type { IssuedInvoice, StipendAgent } from "@stipend-protocol/sdk";
import { publicClient } from "../chain";
import { apiErrorMessage } from "../http";
import { chainTransport } from "../transport";
import { fheFor } from "../fhe-runtime";
import { AGENT_LIMIT, BUDGET, ITEM, USDC_MOCK, agentAccepts } from "./rules";
import type { BotResponse, LabRun, LabStep, PublicRead, Side, StipendRead } from "./rules";

const GAS_PRICE = 120_000_000n;
/** What the visitor's wallet sends to the throwaway owner. About a third is spent on gas; the rest comes back. */
export const LAB_FUNDING = "0.0008";
/** Forwarded by the owner to the agent with createAllowance (two payments of gas). */
const AGENT_GAS = parseEther("0.0003");
const PENDING_KEY = "stipend.leakLab.pending.v1";

const erc20 = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transferFrom(address from, address to, uint256 amount) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export type StepStatus = "pending" | "running" | "done" | "failed";
export interface LiveStep extends LabStep {
  readonly status: StepStatus;
  readonly startedAt?: number;
  readonly endedAt?: number;
}

/** The steps of a run, in order, with their column. */
export const STEP_PLAN: readonly { id: string; side: Side | "setup"; label: string }[] = [
  { id: "fund", side: "setup", label: "Your wallet funds a throwaway owner (gas only)" },
  { id: "mint", side: "public", label: "Owner mints 100 USDCMock" },
  { id: "approve", side: "public", label: "Owner approves the agent for 50.00" },
  { id: "faucet", side: "stipend", label: "Owner claims 100 test cUSDC (encrypted balance)" },
  { id: "operator", side: "stipend", label: "Owner authorizes Stipend for one day" },
  { id: "allowance", side: "stipend", label: "Owner creates an allowance: 50.00 per payment, encrypted in the browser" },
  { id: "public-read", side: "public", label: "Seller bot reads allowance() and balanceOf()" },
  { id: "public-pay", side: "public", label: "Agent pays the quote with transferFrom" },
  { id: "stipend-read", side: "stipend", label: "Seller bot reads the allowance and tries to decrypt the caps" },
  { id: "stipend-pay", side: "stipend", label: "Agent encrypts the quote and pays through Stipend" },
  { id: "stipend-settle", side: "stipend", label: "Seller verifies the payment and decrypts what it received" },
  { id: "sweep", side: "setup", label: "Leftover gas goes back to your wallet" },
];

export interface LiveCallbacks {
  onStep(id: string, patch: Partial<LiveStep>): void;
  onPublicBot(r: BotResponse<PublicRead>): void;
  onStipendBot(r: BotResponse<StipendRead>): void;
}

interface Pending {
  owner: Hex;
  agent: Hex;
  funder: Address;
}

function savePending(p: Pending): void {
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(p));
  } catch {
    // storage unavailable: the sweep in `finally` still runs
  }
}

/** Throwaway keys of a run that did not finish its sweep in this tab (keys stay in sessionStorage only). */
export function loadPending(): Pending | undefined {
  try {
    const v = sessionStorage.getItem(PENDING_KEY);
    return v ? (JSON.parse(v) as Pending) : undefined;
  } catch {
    return undefined;
  }
}

function localWallet(key: Hex): WalletClient {
  return createWalletClient({ account: privateKeyToAccount(key), chain: bscTestnet, transport: chainTransport() });
}

/** Sends what is left on the throwaway keys back to the funder. Returns the sweep transactions. */
export async function sweepPending(p: Pending): Promise<Hex[]> {
  const pub = publicClient();
  const out: Hex[] = [];
  for (const key of [p.agent, p.owner]) {
    const w = localWallet(key);
    const address = w.account!.address;
    const bal = await pub.getBalance({ address });
    const fee = 21_000n * GAS_PRICE;
    if (bal <= fee * 2n) continue;
    const hash = await w.sendTransaction({ account: w.account!, chain: bscTestnet, to: p.funder, value: bal - fee, gas: 21_000n, gasPrice: GAS_PRICE });
    await pub.waitForTransactionReceipt({ hash });
    out.push(hash);
  }
  try {
    sessionStorage.removeItem(PENDING_KEY);
  } catch {
    // ignore
  }
  return out;
}

async function postBot<T>(body: unknown): Promise<T> {
  const res = await fetch("/api/leak-lab/seller", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = (await res.json().catch(() => ({}))) as { message?: string };
  if (!res.ok) throw new Error(apiErrorMessage("The seller bot", res.status, j));
  return j as T;
}

/**
 * Runs the whole negotiation. `funder` is the visitor's connected wallet (one transaction). Resolves with the run
 * (the format of the recording); throws on failure after the sweep was attempted.
 */
export async function runLive(funder: WalletClient, cb: LiveCallbacks): Promise<LabRun> {
  const pub = publicClient();
  const funderAddress = funder.account!.address;
  const ownerKey = generatePrivateKey();
  const agentKey = generatePrivateKey();
  const ownerWallet = localWallet(ownerKey);
  const agentWallet = localWallet(agentKey);
  const owner = ownerWallet.account!.address;
  const agent = agentWallet.account!.address;
  const startedAt = new Date();
  const t0 = performance.now();
  const steps = new Map<string, LiveStep>();

  let current: string | undefined;
  const begin = (id: string, detail?: string) => {
    const plan = STEP_PLAN.find((s) => s.id === id)!;
    const s: LiveStep = { id, side: plan.side, label: plan.label, status: "running", startedAt: Date.now(), ...(detail ? { detail } : {}) };
    steps.set(id, s);
    current = id;
    cb.onStep(id, s);
  };
  const patch = (id: string, p: Partial<LiveStep>) => {
    const s = { ...steps.get(id)!, ...p } as LiveStep;
    steps.set(id, s);
    cb.onStep(id, p);
  };
  const end = (id: string, p: Partial<LiveStep> = {}) => {
    const s = steps.get(id)!;
    const endedAt = Date.now();
    patch(id, { status: "done", endedAt, ms: endedAt - (s.startedAt ?? endedAt), ...p });
    if (current === id) current = undefined;
  };
  const send = async (key: "owner" | "agent", req: { address: Address; abi: typeof erc20; functionName: "mint" | "approve" | "transferFrom"; args: readonly unknown[] }) => {
    const w = key === "owner" ? ownerWallet : agentWallet;
    const { request } = await pub.simulateContract({ ...req, account: w.account!, gasPrice: GAS_PRICE } as never);
    const hash = await w.writeContract(request as never);
    return hash as Hex;
  };

  savePending({ owner: ownerKey, agent: agentKey, funder: funderAddress });
  try {
    // ---- setup --------------------------------------------------------------------------------------------------
    begin("fund", `${LAB_FUNDING} tBNB to throwaway owner ${owner}`);
    const fundHash = await funder.sendTransaction({ account: funder.account!, chain: funder.chain, to: owner, value: parseEther(LAB_FUNDING), gasPrice: GAS_PRICE });
    patch("fund", { txHash: fundHash });
    await pub.waitForTransactionReceipt({ hash: fundHash });
    end("fund");

    // Start the FHE clients now: the owner's encryption and the agent's are needed later.
    const ownerFhe = fheFor(pub, ownerWallet);
    const agentFhe = fheFor(pub, agentWallet);

    begin("mint");
    const mintHash = await send("owner", { address: USDC_MOCK, abi: erc20, functionName: "mint", args: [owner, BUDGET.periodBudget] });
    patch("mint", { txHash: mintHash });
    await pub.waitForTransactionReceipt({ hash: mintHash });
    end("mint");

    begin("approve", `approve(${agent}, 50.00)`);
    const approveHash = await send("owner", { address: USDC_MOCK, abi: erc20, functionName: "approve", args: [agent, BUDGET.ceiling] });
    patch("approve", { txHash: approveHash });
    await pub.waitForTransactionReceipt({ hash: approveHash });
    end("approve");

    const { createStipendOwner, createStipendAgent } = await import("@stipend-protocol/sdk");
    const ownerSdk = createStipendOwner({ publicClient: pub, walletClient: ownerWallet, fhe: await ownerFhe });

    begin("faucet");
    const claim = await ownerSdk.getTestFunds();
    if (!claim.claimed) throw new Error("faucet cooldown on a fresh key (unexpected)");
    end("faucet", { txHash: claim.txHash });

    begin("operator");
    const op = await ownerSdk.authorize({ durationSeconds: 86_400 });
    end("operator", { txHash: op.txHash });

    begin("allowance", "caps 50.00 / 100.00 per day, 3 payments per day, expires in one day");
    const now = Math.floor(Date.now() / 1000);
    const created = await ownerSdk.createAllowance({
      agent,
      perTxCap: BUDGET.ceiling,
      periodCap: BUDGET.periodBudget,
      periodSeconds: BUDGET.periodSeconds,
      expiresAt: now + 86_400,
      maxPaymentsPerPeriod: BUDGET.maxPaymentsPerPeriod,
      gasForAgent: AGENT_GAS,
    });
    end("allowance", { txHash: created.txHash, detail: `allowance #${created.id}, caps encrypted in the browser, 0.0003 tBNB forwarded to the agent for gas` });

    // ---- the seller bot reads both (server, in parallel) ---------------------------------------------------------
    begin("public-read");
    begin("stipend-read");
    const [pubBot, stBot] = await Promise.all([
      postBot<BotResponse<PublicRead>>({ side: "public", owner, agent }),
      postBot<BotResponse<StipendRead> & { invoice: IssuedInvoice }>({ side: "stipend", allowanceId: created.id.toString(), invoice: true }),
    ]);
    cb.onPublicBot(pubBot);
    end("public-read", { ms: pubBot.ms });
    const { invoice, ...stBotPublic } = stBot;
    cb.onStipendBot(stBotPublic);
    end("stipend-read", { ms: stBot.ms });

    // ---- public column: the agent pays the visible-ceiling quote ---------------------------------------------------
    const pubPrice = BigInt(pubBot.quote.price);
    if (!agentAccepts(pubPrice)) throw new Error("the agent refused the public quote (above its limit)");
    begin("public-pay");
    const payHash = await send("agent", { address: USDC_MOCK, abi: erc20, functionName: "transferFrom", args: [owner, pubBot.seller, pubPrice] });
    patch("public-pay", { txHash: payHash });
    const payRcpt = await pub.waitForTransactionReceipt({ hash: payHash });
    const transfer = parseEventLogs({ abi: erc20, eventName: "Transfer", logs: payRcpt.logs }).find((l) => l.args.to.toLowerCase() === pubBot.seller.toLowerCase());
    if (!transfer) throw new Error("no Transfer to the seller in the receipt");
    end("public-pay");

    // ---- Stipend column: the agent pays the blind quote through Stipend ------------------------------------------
    const agentSdk: StipendAgent = createStipendAgent({
      publicClient: pub,
      walletClient: agentWallet,
      fhe: await agentFhe,
      allowanceId: created.id,
      maxPrice: AGENT_LIMIT,
      expectedPayTo: stBot.seller,
    });
    begin("stipend-pay");
    const payment = await agentSdk.pay(invoice, { onEvent: (e) => (e.type === "submitted" ? patch("stipend-pay", { txHash: e.txHash }) : undefined) });
    end("stipend-pay", { txHash: payment.txHash, detail: `encrypted in ${(payment.timings.encryptMs / 1000).toFixed(1)} s; on chain the amount is a ciphertext handle` });

    begin("stipend-settle");
    const res = await agentSdk.fetchWithPay(ITEM.path, undefined, { resume: payment.proof, maxPrice: AGENT_LIMIT });
    if (!res.ok) throw new Error(apiErrorMessage("The seller", res.status, await res.json().catch(() => undefined)));
    const delivered = (await res.json()) as { received: string; finality: string };
    end("stipend-settle");

    const run: LabRun = {
      version: 1,
      startedAt: startedAt.toISOString(),
      chainId: 97,
      item: { title: ITEM.title, listPrice: ITEM.listPrice.toString() },
      budget: { ceiling: BUDGET.ceiling.toString(), periodBudget: BUDGET.periodBudget.toString() },
      accounts: { owner, agent, seller: pubBot.seller },
      allowanceId: created.id.toString(),
      steps: [],
      public: { bot: pubBot, payment: { txHash: payHash, amount: transfer.args.value.toString(), block: payRcpt.blockNumber.toString() } },
      stipend: {
        bot: stBotPublic,
        payment: {
          txHash: payment.txHash,
          transferred: payment.transferred,
          paymentIndex: payment.paymentIndex,
          block: payment.blockNumber.toString(),
          invoiceId: withoutSecret(invoice).invoiceId,
        },
        settled: { received: delivered.received, finality: delivered.finality },
      },
      totalMs: Math.round(performance.now() - t0),
    };

    begin("sweep");
    const swept = await sweepPending({ owner: ownerKey, agent: agentKey, funder: funderAddress });
    end("sweep", swept.length ? { txHash: swept[swept.length - 1]! } : {});
    return {
      ...run,
      steps: STEP_PLAN.map((p) => steps.get(p.id)).filter((s): s is LiveStep => !!s).map(({ id, side, label, detail, txHash, ms }) => ({
        id,
        side,
        label,
        ...(detail ? { detail } : {}),
        ...(txHash ? { txHash } : {}),
        ...(ms !== undefined ? { ms } : {}),
      })),
    };
  } catch (e) {
    if (current) patch(current, { status: "failed", endedAt: Date.now() });
    // Return the leftover gas even when the run failed (the keys stay in sessionStorage if this fails too).
    await sweepPending({ owner: ownerKey, agent: agentKey, funder: funderAddress }).catch(() => {});
    throw e;
  }
}

export { deployment };
