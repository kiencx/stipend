// "Shared with me": allowances whose owner added the connected wallet as a viewer. Pure helpers (unit tested); the chain
// reads are in lib/chain.ts (`listSharedAllowances`).

/** Newest allowance ids scanned for viewer membership. One eth_call (a multicall with viem's calldata splitting turned
 *  off) reads the viewer lists of `VIEWER_SCAN_BATCH` ids: 4,000 ids cost 10 calls. The primary chain-97 RPCs in
 *  lib/endpoints.ts accept 400-call multicalls; the last fallback may time out on large batches. */
export const VIEWER_SCAN_CAP = 4_000;
export const VIEWER_SCAN_BATCH = 400;

/** Ids to scan, newest first: `next - 1` down to 1, at most `cap` of them. Allowance ids are sequential from 1. */
export function viewerScanIds(next: bigint, cap = VIEWER_SCAN_CAP): { ids: bigint[]; truncated: boolean } {
  const ids: bigint[] = [];
  for (let i = next - 1n; i >= 1n && ids.length < cap; i--) ids.push(i);
  return { ids, truncated: next - 1n > BigInt(cap) };
}

export function isViewerOf(viewers: readonly string[], account: string): boolean {
  const a = account.toLowerCase();
  return viewers.some((v) => v.toLowerCase() === a);
}

/**
 * Ids among `ids` whose viewer list contains `viewer`, reading the lists `batch` ids at a time with `readViewers`. A
 * failed read throws (no id is silently skipped): the caller keeps its previous answer and shows the error.
 */
export async function findViewerIds(
  ids: readonly bigint[],
  viewer: string,
  readViewers: (ids: bigint[]) => Promise<readonly (readonly string[])[]>,
  batch = VIEWER_SCAN_BATCH,
): Promise<bigint[]> {
  const hits: bigint[] = [];
  for (let i = 0; i < ids.length; i += batch) {
    const slice = ids.slice(i, i + batch);
    const lists = await readViewers(slice);
    if (lists.length !== slice.length) throw new Error("viewer scan: wrong number of results");
    lists.forEach((l, j) => {
      if (isViewerOf(l, viewer)) hits.push(slice[j]!);
    });
  }
  return hits;
}

export type ConsoleLayout = "owner" | "viewer";

/** How /app lays out a wallet: a wallet that owns nothing but views something sees the shared allowances first, with
 *  the owner setup folded away. */
export function consoleLayout(counts: { owned: number | undefined; shared: number | undefined }): ConsoleLayout {
  return counts.owned === 0 && (counts.shared ?? 0) > 0 ? "viewer" : "owner";
}

/** The layout once both lists have been read (or failed), else `undefined`. The console fixes it at that point and
 *  never switches while mounted, so nothing on screen is remounted by a later change of either list. */
export function settledLayout(q: { owned: number | undefined; shared: number | undefined; ownedPending: boolean; sharedPending: boolean }): ConsoleLayout | undefined {
  if (q.ownedPending || q.sharedPending) return undefined;
  return consoleLayout(q);
}

const notEntitled = (e: unknown) => (e as { code?: unknown } | undefined)?.code === "not_entitled";

/**
 * Decrypts `handles` in one request; if the account is not on the ACL of some of them (`not_entitled`), decrypts each
 * distinct handle on its own and reports the refused ones as `undefined` ("not shared") instead of failing the whole
 * read. Any other error is thrown.
 */
export async function decryptGranted<K extends string, H extends string>(
  handles: Readonly<Record<K, H>>,
  decrypt: (hs: H[]) => Promise<bigint[]>,
): Promise<Record<K, bigint | undefined>> {
  const keys = Object.keys(handles) as K[];
  const distinct = [...new Set(keys.map((k) => handles[k]))];
  const byHandle = new Map<H, bigint | undefined>();
  try {
    const values = await decrypt(distinct);
    distinct.forEach((h, i) => byHandle.set(h, values[i]));
  } catch (e) {
    if (!notEntitled(e)) throw e;
    for (const h of distinct) {
      try {
        byHandle.set(h, (await decrypt([h]))[0]);
      } catch (inner) {
        if (!notEntitled(inner)) throw inner;
        byHandle.set(h, undefined);
      }
    }
  }
  return Object.fromEntries(keys.map((k) => [k, byHandle.get(handles[k])])) as Record<K, bigint | undefined>;
}
