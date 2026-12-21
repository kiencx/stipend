/** POST /api/providers/{id}/deliver: hosted demo provider (bearer-authenticated; see lib/server/provider-routes.ts). */
import { providerPostResponse } from "@/lib/server/provider-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Encrypting or decrypting with the Zama relayer and waiting for a chain-97 receipt fit well inside this.
export const maxDuration = 60;

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  return providerPostResponse((await ctx.params).id, "/deliver", request);
}
