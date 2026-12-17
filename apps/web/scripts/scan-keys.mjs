// Scans the build output for secret values from the root .env (and the derived invoice key). Prints only variable
// names and counts, never a value. Exit 1 if any secret is found. Usage: pnpm --filter @stipend/web scan:keys
import { createHmac } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const envPath = join(here, "../../../.env");
const env = { ...(existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {}), ...process.env };
const secrets = new Map();
for (const [k, v] of Object.entries(env)) {
  if (typeof v === "string" && /^(0x)?[0-9a-fA-F]{64}$/.test(v) && /KEY/.test(k)) secrets.set(k, v.replace(/^0x/, "").toLowerCase());
}
const mk = env.MERCHANT_PRIVATE_KEY || env.SPIKE_MERCHANT_PRIVATE_KEY;
if (mk) secrets.set("derived invoice key", createHmac("sha256", Buffer.from(mk.replace(/^0x/, ""), "hex")).update("stipend/demo-merchant/invoice-key/v1").digest("hex"));

const roots = process.argv.slice(2).length ? process.argv.slice(2) : [join(here, "../.next")];
let files = 0;
const hits = new Map();
function walk(p) {
  const st = statSync(p);
  if (st.isDirectory()) return readdirSync(p).forEach((f) => walk(join(p, f)));
  files++;
  const body = readFileSync(p).toString("latin1").toLowerCase();
  for (const [k, v] of secrets) if (body.includes(v)) hits.set(k, [...(hits.get(k) ?? []), p]);
}
for (const r of roots) if (existsSync(r)) walk(r);
console.log(`scanned ${files} files under ${roots.join(", ")} for ${secrets.size} secrets: ${[...secrets.keys()].join(", ")}`);
if (hits.size) {
  for (const [k, ps] of hits) console.log(`FOUND ${k} in ${ps.length} file(s): ${ps.slice(0, 5).join(", ")}`);
  process.exit(1);
}
console.log("no secret value found");
