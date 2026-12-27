/**
 * The auction a Claude model ran by itself on chain 97 (RFQ #5, 20 Dec 2026), step by step for the landing page.
 * Tool results, times and hashes come from docs/qa/stipend-v4-codex-live/live.json; test/guest-run.test.ts compares them.
 */
import type { Hex } from "viem";

export interface AgentStep {
  /** The MCP tool the model called. */
  readonly tool: string;
  /** When its result came back (UTC). */
  readonly at: string;
  readonly title: string;
  readonly body: string;
  readonly txs: readonly Hex[];
}

export const AGENT_RUN = {
  rfqId: "5",
  model: "Claude Opus 5.5",
  /** What the winner was paid, decrypted afterwards by the owner and by the winner (6 decimals). */
  paid: 2_400_000n,
  record: "docs/qa/stipend-v4-codex-live/live.json",
} as const;

export const AGENT_STEPS: readonly AgentStep[] = [
  {
    tool: "stipend_rfq_list_providers",
    at: "2026-12-20T14:46:07.356Z",
    title: "Looks up the suppliers",
    body: "It gets the three the owner approved. The spending limits are encrypted, so it gets no figure for them.",
    txs: [],
  },
  {
    tool: "stipend_rfq_create_request",
    at: "2026-12-20T14:46:25.549Z",
    title: "Opens the auction",
    body: "It describes the report we ordered and invites all three.",
    txs: ["0xf91d8b3d8c292c0b462fd52886697b9d732089f74b59c373e4871c897502db8e"],
  },
  {
    tool: "stipend_rfq_request_quotes",
    at: "2026-12-20T14:46:50.847Z",
    title: "Asks for prices",
    body: "Each supplier encrypts its own price and sends it to the contract. Claude is told that they bid, not what.",
    txs: [
      "0xfd9ef6e4fc182867c9f2ab1e4045f971934ab4160bf230d9fc4f87a27a0621c2",
      "0xbac29ca877484e44512eec18aaaad631506c8db97712ecc3e7cd32d21c9d7bcc",
      "0x5ce779128c9a51db05f360d9d96b970c5ac27dfb12562d2467b7796098e5b670",
    ],
  },
  {
    tool: "stipend_rfq_request_quotes",
    at: "2026-12-20T14:46:59.042Z",
    title: "Asks again",
    body: "A repeated request is safe: all three bids were already in, so nothing was sent twice.",
    txs: [],
  },
  {
    tool: "stipend_rfq_settle",
    at: "2026-12-20T14:47:47.797Z",
    title: "Settles after the deadline",
    body: "The contract finds the lowest bid, checks it against the limits and pays, all on encrypted values.",
    txs: ["0x361ae9e263d457c79597ef538ce88ddf7d8e06927a5f67ee1a566c1b60c04acb"],
  },
  {
    tool: "stipend_rfq_receipt",
    at: "2026-12-20T14:47:56.693Z",
    title: "Reads the receipt",
    body: "It gets transaction hashes and encrypted amounts. It cannot open them.",
    txs: [],
  },
  {
    tool: "stipend_rfq_retrieve_service",
    at: "2026-12-20T14:48:15.601Z",
    title: "Collects the report",
    body: "The supplier whose own payout decrypted to more than zero delivers “BSC Market Intelligence Report”.",
    txs: [],
  },
];

/** Time since the first result, as m:ss. */
export function sinceStart(at: string): string {
  const s = Math.floor((Date.parse(at) - Date.parse(AGENT_STEPS[0]!.at)) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
