// Typical durations per step, measured on chain 97 in G2/G3 (docs/g2-e2e.md, docs/g3-web.md). Shown next to the live
// timer while a step waits or runs, so users know what to expect. Encryption is ~40% slower in browsers that are not
// cross-origin isolated (Safari).

/** Steps of the owner console's actions (keys used by `RunControl.step`). */
export const ACTION_TYPICAL: Record<string, string> = {
  encrypt: "usually 4–10 s",
  sign: "waits for your wallet",
  mine: "usually 3–6 s",
  read: "under 1 s",
  decrypt: "under 1 s",
  permit: "waits for your wallet",
  decrypt2: "usually 4–6 s",
  ask: "usually 1–3 s",
  wait: "about 2 s",
};

/** Steps of a demo-agent purchase. */
export const PURCHASE_TYPICAL: Record<string, string> = {
  request: "under 1 s",
  encrypt: "usually 4–10 s",
  tx: "usually 4–6 s",
  verify: "usually 4–8 s",
  result: "instant",
};
