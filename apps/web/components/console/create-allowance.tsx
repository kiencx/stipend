"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { Address, WalletClient } from "viem";
import { ADDRESSES, DEMO_AGENT_GAS, TOKEN_SYMBOL } from "@/lib/config";
import { rememberCreatedBlock } from "@/lib/chain";
import { validateAllowanceForm } from "@/lib/allowance-form";
import type { AllowanceFormInput } from "@/lib/allowance-form";
import { createDemoAgentKey, demoAgentAddress, loadDemoAgentKey } from "@/lib/demo-agent";
import { useDemoAgent } from "@/lib/use-demo-agent";
import { PERIOD_CHOICES } from "@/lib/format";
import { ownerClient } from "@/lib/owner-session";
import { useRunner } from "@/lib/use-runner";
import { useNowSeconds } from "../client-ui";
import { useFheState } from "../fhe-status";
import { Button, Field, cx, inputClass } from "../ui";
import { DemoAgentLink } from "./owner-console";
import { RunSteps } from "./run-steps";

const DEFAULTS: AllowanceFormInput = {
  agent: "",
  perTxCap: "5",
  periodCap: "12",
  periodSeconds: 86400,
  expiresInDays: "2",
  maxPayments: "10",
  gasForAgent: "0",
};

const FORBIDDEN_AGENTS = [ADDRESSES.stipend, ADDRESSES.token, ADDRESSES.faucet];

export function CreateAllowanceForm({
  owner,
  walletClient,
  operatorUntil,
  operatorActive,
  prefillDemo,
  onCreated,
}: {
  owner: Address;
  walletClient: WalletClient;
  operatorUntil: number | undefined;
  operatorActive: boolean;
  /** Fill in this tab's demo agent (generated now if the tab has none). */
  prefillDemo?: boolean;
  onCreated?: () => void;
}) {
  const qc = useQueryClient();
  const fhe = useFheState();
  const run = useRunner();
  const [input, setInput] = useState<AllowanceFormInput>(() => {
    // Reads sessionStorage directly (the agent page created the key before linking here); never generates one here.
    const key = prefillDemo ? loadDemoAgentKey() : undefined;
    return key ? { ...DEFAULTS, agent: demoAgentAddress(key), gasForAgent: DEMO_AGENT_GAS } : DEFAULTS;
  });
  const [touched, setTouched] = useState(false);
  const demoAgent = useDemoAgent().address;
  const [created, setCreated] = useState<{ id: bigint; agent: Address }>();
  const nowSeconds = useNowSeconds(30_000);

  // The ticking clock only refreshes errors and warnings; the expiry sent is computed at the time of the submit.
  const result = useMemo(() => validateAllowanceForm(input, { owner, forbidden: FORBIDDEN_AGENTS, nowSeconds, operatorUntil }), [input, owner, operatorUntil, nowSeconds]);
  const errors = touched && !result.ok ? result.errors : {};
  const set = (k: keyof AllowanceFormInput) => (e: { target: { value: string } }) =>
    setInput((s) => ({ ...s, [k]: k === "periodSeconds" ? Number(e.target.value) : e.target.value }));
  const isDemo = demoAgent !== undefined && input.agent.toLowerCase() === demoAgent.toLowerCase();
  const fheReady = fhe.phase === "ready";

  const pickDemo = (address: Address) => setInput((s) => ({ ...s, agent: address, gasForAgent: s.gasForAgent === "0" || s.gasForAgent === "" ? DEMO_AGENT_GAS : s.gasForAgent }));

  return (
    <form
      noValidate
      className="flex flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        setTouched(true);
        const fresh = validateAllowanceForm(input, { owner, forbidden: FORBIDDEN_AGENTS, nowSeconds: Math.floor(Date.now() / 1000), operatorUntil });
        if (!fresh.ok) return;
        const p = fresh.params;
        void run.run(async (ctl) => {
          ctl.step("encrypt", "Encrypting both caps in your browser (one proof)");
          const o = await ownerClient(walletClient, ctl, "allowance");
          const r = await o.createAllowance({
            agent: p.agent,
            perTxCap: p.perTxCap,
            periodCap: p.periodCap,
            periodSeconds: p.periodSeconds,
            expiresAt: p.expiresAt,
            maxPaymentsPerPeriod: p.maxPaymentsPerPeriod,
            gasForAgent: p.gasForAgent,
          });
          rememberCreatedBlock(r.id, r.blockNumber);
          setCreated({ id: r.id, agent: p.agent });
          onCreated?.();
          await qc.invalidateQueries({ queryKey: ["allowances", owner] });
          await qc.invalidateQueries({ queryKey: ["agent-allowances"] });
        });
      }}
    >
      <p className="text-[14px] text-ink-2">
        Caps are in {TOKEN_SYMBOL}. They are encrypted here, sent as ciphertext with one input proof, and never readable by the agent or the seller.
      </p>

      <div className="mt-4 space-y-3">
        <Field label="Agent address" htmlFor="agent" error={errors.agent} hint={isDemo ? "Demo agent of this tab (key in sessionStorage only)." : "The address that will call pay()."}>
          <input
            id="agent"
            className={cx(inputClass, "font-mono text-[13px]")}
            placeholder="0x…"
            value={input.agent}
            onChange={set("agent")}
            aria-invalid={!!errors.agent}
            aria-describedby={errors.agent ? "agent-error" : "agent-hint"}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          {demoAgent && !isDemo && (
            <Button size="sm" variant="outline" onClick={() => pickDemo(demoAgent)}>
              Use this tab&apos;s demo agent
            </Button>
          )}
          {!demoAgent && (
            <Button size="sm" variant="outline" onClick={() => pickDemo(demoAgentAddress(createDemoAgentKey()))}>
              Generate a demo agent key in this browser
            </Button>
          )}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <Field label="Per-payment cap" htmlFor="perTx" error={errors.perTxCap}>
            <input id="perTx" inputMode="decimal" className={cx(inputClass, "tabular")} value={input.perTxCap} onChange={set("perTxCap")} aria-invalid={!!errors.perTxCap} />
          </Field>
          <Field label="Budget per period" htmlFor="period" error={errors.periodCap}>
            <input id="period" inputMode="decimal" className={cx(inputClass, "tabular")} value={input.periodCap} onChange={set("periodCap")} aria-invalid={!!errors.periodCap} />
          </Field>
          <Field label="Period" htmlFor="periodLen" error={errors.periodSeconds}>
            <select id="periodLen" className={inputClass} value={input.periodSeconds} onChange={set("periodSeconds")}>
              {PERIOD_CHOICES.map((p) => (
                <option key={p.seconds} value={p.seconds}>
                  {p.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Max payments / period" htmlFor="maxPay" error={errors.maxPayments} hint="Public. Bounds cap probing.">
            <input id="maxPay" inputMode="numeric" className={cx(inputClass, "tabular")} value={input.maxPayments} onChange={set("maxPayments")} aria-invalid={!!errors.maxPayments} />
          </Field>
          <Field label="Expires in (days)" htmlFor="expiry" error={errors.expiresInDays}>
            <input id="expiry" inputMode="decimal" className={cx(inputClass, "tabular")} value={input.expiresInDays} onChange={set("expiresInDays")} aria-invalid={!!errors.expiresInDays} />
          </Field>
          <Field label="Gas for agent (tBNB)" htmlFor="gas" error={errors.gasForAgent} hint="Sent with the transaction.">
            <input id="gas" inputMode="decimal" className={cx(inputClass, "tabular")} value={input.gasForAgent} onChange={set("gasForAgent")} aria-invalid={!!errors.gasForAgent} />
          </Field>
        </div>
      </div>

      {result.warnings.length > 0 && (
        <ul className="mt-3 space-y-1 text-[12px] text-brass">
          {result.warnings.map((w) => (
            <li key={w}>• {w}</li>
          ))}
        </ul>
      )}
      {!operatorActive && <p className="mt-3 text-[12px] text-brass">Authorize Stipend first (step 2), or payments from this allowance will fail.</p>}

      <div className="mt-auto pt-4">
        <Button type="submit" variant="seal" className="w-full" busy={run.busy} disabled={!fheReady || run.busy}>
          {fheReady ? "Encrypt caps and create allowance" : "Waiting for encryption keys…"}
        </Button>
        {!fheReady && <p className="mt-2 text-[12px] text-muted">Encryption unlocks when the keys finish loading (status at the top).</p>}
      </div>
      <RunSteps steps={run.steps} error={run.error} />
      {created && !run.busy && !run.error && (
        <p role="status" className="mt-3 rounded-lg border border-moss/30 bg-moss-wash px-3 py-2 text-[13px] text-moss">
          Allowance #{created.id.toString()} created.{" "}
          {demoAgent && created.agent.toLowerCase() === demoAgent.toLowerCase() ? <DemoAgentLink /> : "Give the agent its id."}
        </p>
      )}
    </form>
  );
}
