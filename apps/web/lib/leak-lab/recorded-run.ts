// The recorded Leak Lab run shown to visitors without a wallet. Made by the live code: e2e/leak-lab-live.spec.ts with
// LEAK_LAB_RECORD=1 wrote recorded-run.json from the page's own run data (no secrets). Every transaction hash in it is
// real and listed in docs/leak-lab-mcp.md.
import recorded from "./recorded-run.json";
import type { LabRun } from "./rules";

export const RECORDED_RUN: LabRun | null = recorded as unknown as LabRun;
