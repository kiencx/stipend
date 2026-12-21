/**
 * Production build secret-leakage scanner for @stipend/web (L-01).
 *
 * Explicit status classifications:
 * - PASS         (exit 0): >=1 configured secret value was checked across >=1 build files, 0 secret values matched,
 *                          and 0 static client-bundle server-secret exposures were detected.
 * - FAIL         (exit 1): >=1 configured secret value (including Next.js-inlined NEXT_PUBLIC_* secrets or the
 *                          derived merchant invoice key) appeared in build artifacts, OR static client-bundle
 *                          hygiene checks detected accidental server-secret exposure.
 * - INCONCLUSIVE (exit 0 default, exit 2 in --strict mode): build files were scanned and static checks passed,
 *                          but 0 configured secret values were available to compare against — CANNOT prove absence
 *                          of unconfigured runtime secrets.
 * - ERROR        (exit 3): missing/unreadable build directory, 0 files scanned, unknown CLI flag, or scanner error.
 *
 * Security invariants:
 * - NEVER prints, logs, or returns any secret value (neither real nor synthetic); prints variable names and counts only.
 * - NEVER flags arbitrary public addresses, transaction hashes, ciphertext handles, or ABI selectors as secrets.
 * - Uses `lstatSync` and skips symbolic links inside build trees to avoid cycles, dangling-link crashes, or root escapes.
 *
 * Usage:
 *   pnpm --filter @stipend/web scan:keys              # default mode (INCONCLUSIVE exits 0 with explicit warning)
 *   pnpm --filter @stipend/web scan:keys:strict       # strict mode  (INCONCLUSIVE exits 2 — CI/release gate)
 *   node scripts/scan-keys.mjs --strict --no-dotenv --json <dir...>
 */
import { createHmac } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ENV_PATH = join(here, "../../../.env");
export const DEFAULT_BUILD_ROOT = join(here, "../.next");

export const EXIT_CODES = Object.freeze({
  PASS: 0,
  FAIL: 1,
  INCONCLUSIVE_STRICT: 2,
  ERROR: 3,
});

const SERVER_SECRET_ENV_NAMES =
  "MERCHANT_PRIVATE_KEY|MERCHANT_INVOICE_KEY|DEPLOYER_PRIVATE_KEY|SPIKE_MERCHANT_PRIVATE_KEY|SPIKE_AGENT_PRIVATE_KEY|STIPEND_OPERATOR_PRIVATE_KEY|STIPEND_AGENT_PRIVATE_KEY|STIPEND_PROVIDER_ALPHAFLOW_KEY|STIPEND_PROVIDER_MERIDIAN_KEY|STIPEND_PROVIDER_KEYSTONE_KEY|STIPEND_PROVIDER_AUTH_TOKEN|STIPEND_PROVIDER_PRICE_SECRET|STIPEND_LIVE_OPERATOR_KEY|KV_REST_API_TOKEN|ETHERSCAN_API_KEY";

const SERVER_ENV_READ_NAMES = `${SERVER_SECRET_ENV_NAMES}|BSC_RPC_URL`;

/** Static client-bundle exposure checks run ONLY on client-shipped static artifacts (e.g. `.next/static/**`). */
const CLIENT_STATIC_EXPOSURE_PATTERNS = [
  {
    id: "next_public_secret_env",
    description: "NEXT_PUBLIC_* secret/private-key environment variable name exposed in client bundle",
    regex: /\bNEXT_PUBLIC_[A-Z0-9_]*(?:PRIVATE_KEY|SECRET_KEY|INVOICE_KEY|API_TOKEN|API_KEY|AUTH_TOKEN|MNEMONIC|SEED_PHRASE)\b/,
  },
  {
    id: "pem_private_key_header",
    description: "PEM private key header detected in client static bundle",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/,
  },
  {
    id: "server_secret_assignment_in_client",
    description: "Server-only secret variable assignment/literal detected in client static bundle",
    regex: new RegExp(
      `(?:["'\`])?(?:${SERVER_SECRET_ENV_NAMES})(?:["'\`])?\\s*[:=]\\s*["'\`](?:0x)?[A-Za-z0-9_\\-+/=]{16,}["'\`]`,
    ),
  },
  {
    id: "server_only_env_read_in_client_chunk",
    description: "Direct process.env read of a server-only private key/token inside a client static JS chunk",
    regex: new RegExp(
      `\\bprocess\\.env(?:\\.(?:${SERVER_ENV_READ_NAMES})\\b|\\[["'\`](?:${SERVER_ENV_READ_NAMES})["'\`]\\])`,
    ),
  },
];

const SERVER_SECRET_ENV_NAME_RE =
  /(?:PRIVATE_KEY|INVOICE_KEY|SECRET_KEY|API_TOKEN|API_KEY|AUTH_TOKEN|REVISION_AUTH_TOKEN|MNEMONIC|SEED_PHRASE|^MERCHANT_.*KEY$|^SPIKE_.*KEY$|^DEPLOYER_.*KEY$|^STIPEND_.*KEY$)/i;

const NEXT_PUBLIC_SECRET_NAME_RE =
  /^NEXT_PUBLIC_[A-Z0-9_]*(?:PRIVATE_KEY|SECRET_KEY|INVOICE_KEY|API_TOKEN|API_KEY|AUTH_TOKEN|MNEMONIC|SEED_PHRASE)$/i;

/**
 * Extracts configured secret values to search for (NEVER returns values in scan results!).
 * - Includes server-only secret keys/tokens AND any misconfigured `NEXT_PUBLIC_*` secret-named variables
 *   (because Next.js inlines `NEXT_PUBLIC_*` literal values at build time and strips the variable name!).
 * - Normalizes `>= 64`-hex values (`0x`-prefixed or bare, case-insensitive) so `MERCHANT_INVOICE_KEY` (32+ bytes)
 *   and 32-byte private keys are caught in either representation.
 * - Derives the stateless HMAC-SHA256 merchant invoice key when `MERCHANT_PRIVATE_KEY` or `SPIKE_MERCHANT_PRIVATE_KEY` is set.
 */
function collectConfiguredSecrets(envObj) {
  const secrets = new Map();
  for (const [k, raw] of Object.entries(envObj)) {
    if (typeof raw !== "string") continue;
    const v = raw.trim();
    if (!v) continue;

    if (k.startsWith("NEXT_PUBLIC_")) {
      // Only skip non-secret NEXT_PUBLIC_* config (RPC URLs, addresses, chain IDs).
      // Secret-named NEXT_PUBLIC_* variables MUST be value-scanned because Next.js inlines their literal values!
      if (!NEXT_PUBLIC_SECRET_NAME_RE.test(k)) continue;
      if (/^(0x)?[0-9a-fA-F]{64,}$/.test(v)) {
        secrets.set(k, v.replace(/^0x/i, "").toLowerCase());
      } else if (v.length >= 16) {
        secrets.set(k, v.toLowerCase());
      }
      continue;
    }

    if (/^(0x)?[0-9a-fA-F]{64,}$/.test(v) && /KEY/i.test(k)) {
      secrets.set(k, v.replace(/^0x/i, "").toLowerCase());
    } else if (SERVER_SECRET_ENV_NAME_RE.test(k) && v.length >= 24) {
      secrets.set(k, v.toLowerCase());
    }
  }

  const mkPrimary = typeof envObj.MERCHANT_PRIVATE_KEY === "string" ? envObj.MERCHANT_PRIVATE_KEY.trim() : "";
  const mkFallback = typeof envObj.SPIKE_MERCHANT_PRIVATE_KEY === "string" ? envObj.SPIKE_MERCHANT_PRIVATE_KEY.trim() : "";
  const mkRaw = mkPrimary || mkFallback;
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(mkRaw)) {
    const derived = createHmac("sha256", Buffer.from(mkRaw.replace(/^0x/i, ""), "hex"))
      .update("stipend/demo-merchant/invoice-key/v1")
      .digest("hex");
    secrets.set("derived invoice key", derived.toLowerCase());
  }
  return secrets;
}

/** Merges `.env` with `overrideEnv` without letting `undefined` or empty-string values clobber non-empty `.env` entries. */
function mergeEnvNonClobbering(fileEnv, overrideEnv) {
  const out = { ...fileEnv };
  for (const [k, v] of Object.entries(overrideEnv)) {
    if (typeof v === "string" && v.trim().length > 0) {
      out[k] = v;
    }
  }
  return out;
}

function isClientStaticArtifact(root, filePath) {
  const normRoot = root.replaceAll("\\", "/").replace(/\/+$/, "");
  const normFile = filePath.replaceAll("\\", "/");
  const rel = relative(root, filePath).replaceAll("\\", "/");
  // Handle scanning `.next` (rel starts with `static/`), scanning `.next/static` directly (root ends with `/static`),
  // or scanning a workspace root containing `/.next/static/`. Avoid false positives on `server/app/static/`.
  if (normRoot.endsWith("/.next/static") || normRoot.endsWith("/static")) return true;
  if (rel === "static" || rel.startsWith("static/")) return true;
  if (normFile.includes("/.next/static/")) return true;
  return false;
}

/**
 * Scans build output directories for configured secret values and static client-bundle server-secret exposures.
 * Never includes any secret value in the returned object.
 */
export function scanBuildForSecrets(options = {}) {
  const roots = (options.roots && options.roots.length > 0 ? options.roots : [DEFAULT_BUILD_ROOT]).map((r) => resolve(r));
  const strict = Boolean(options.strict);
  const readDotenv = options.readDotenv !== false;
  const envPath = options.envPath ?? DEFAULT_ENV_PATH;
  const checkStaticClientExposure = options.checkStaticClientExposure !== false;

  let mergedEnv;
  try {
    const fileEnv = readDotenv && existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
    mergedEnv = mergeEnvNonClobbering(fileEnv, options.env ?? process.env);
  } catch (e) {
    return {
      status: "ERROR",
      exitCode: EXIT_CODES.ERROR,
      strict,
      roots,
      filesScanned: 0,
      staticFilesScanned: 0,
      secretsChecked: 0,
      secretNames: [],
      hits: [],
      staticHits: [],
      summary: `Scanner error while reading environment configuration: ${(e && e.code) || "read_error"}`,
    };
  }

  const missingRoots = roots.filter((r) => !existsSync(r));
  if (missingRoots.length > 0) {
    return {
      status: "ERROR",
      exitCode: EXIT_CODES.ERROR,
      strict,
      roots,
      filesScanned: 0,
      staticFilesScanned: 0,
      secretsChecked: 0,
      secretNames: [],
      hits: [],
      staticHits: [],
      summary: `Build output directory missing: ${missingRoots.join(", ")}. Run production build first.`,
    };
  }

  const secrets = collectConfiguredSecrets(mergedEnv);
  const secretNames = [...secrets.keys()].sort();
  const valueHitMap = new Map();
  const staticHitMap = new Map();
  let filesScanned = 0;
  let staticFilesScanned = 0;

  try {
    const scanFile = (root, p) => {
      filesScanned++;
      const rawBuf = readFileSync(p);
      const lowerBody = rawBuf.toString("latin1").toLowerCase();
      const relPath = relative(root, p).replaceAll("\\", "/") || p;

      for (const [secretName, secretValLower] of secrets) {
        if (lowerBody.includes(secretValLower)) {
          const list = valueHitMap.get(secretName) ?? [];
          list.push(relPath);
          valueHitMap.set(secretName, list);
        }
      }

      if (checkStaticClientExposure && isClientStaticArtifact(root, p) && /\.(?:js|mjs|cjs|json|css|html|txt|map)$/i.test(p)) {
        staticFilesScanned++;
        const utf8Body = rawBuf.toString("utf8");
        for (const rule of CLIENT_STATIC_EXPOSURE_PATTERNS) {
          if (rule.regex.test(utf8Body)) {
            const list = staticHitMap.get(rule.id) ?? [];
            list.push(relPath);
            staticHitMap.set(rule.id, list);
          }
        }
      }
    };

    const walk = (root, p, isRoot = false) => {
      // Validate top-level root with statSync (allows symlinked tmp dirs like /var -> /private/var),
      // and use lstatSync for all interior entries so symlink cycles/dangling links never crash or escape the root.
      const st = isRoot ? statSync(p) : lstatSync(p);
      if (!isRoot && st.isSymbolicLink()) return;
      if (st.isDirectory()) {
        for (const entry of readdirSync(p)) {
          walk(root, join(p, entry), false);
        }
        return;
      }
      if (!st.isFile()) return;
      scanFile(root, p);
    };

    for (const r of roots) walk(r, r, true);
  } catch (e) {
    const hitsSoFar = [...valueHitMap.entries()].map(([secretName, files]) => ({
      secretName,
      count: files.length,
      files: files.slice(0, 10),
    }));
    const staticHitsSoFar = [...staticHitMap.entries()].map(([pattern, files]) => ({
      pattern,
      count: files.length,
      files: files.slice(0, 10),
    }));
    if (hitsSoFar.length > 0 || staticHitsSoFar.length > 0) {
      return {
        status: "FAIL",
        exitCode: EXIT_CODES.FAIL,
        strict,
        roots,
        filesScanned,
        staticFilesScanned,
        secretsChecked: secrets.size,
        secretNames,
        hits: hitsSoFar,
        staticHits: staticHitsSoFar,
        summary: `FAIL: detected ${hitsSoFar.length} secret value match(es) and ${staticHitsSoFar.length} static exposure(s) before walk error (${(e && e.code) || "walk_error"}).`,
      };
    }
    return {
      status: "ERROR",
      exitCode: EXIT_CODES.ERROR,
      strict,
      roots,
      filesScanned,
      staticFilesScanned,
      secretsChecked: secrets.size,
      secretNames,
      hits: [],
      staticHits: [],
      summary: `Scanner error while walking build artifacts: ${(e && e.code) || "walk_error"}`,
    };
  }

  if (filesScanned === 0) {
    return {
      status: "ERROR",
      exitCode: EXIT_CODES.ERROR,
      strict,
      roots,
      filesScanned: 0,
      staticFilesScanned: 0,
      secretsChecked: secrets.size,
      secretNames,
      hits: [],
      staticHits: [],
      summary: `No build files found under ${roots.join(", ")}.`,
    };
  }

  const hits = [...valueHitMap.entries()].map(([secretName, files]) => ({ secretName, count: files.length, files: files.slice(0, 10) }));
  const staticHits = [...staticHitMap.entries()].map(([pattern, files]) => ({ pattern, count: files.length, files: files.slice(0, 10) }));

  if (hits.length > 0 || staticHits.length > 0) {
    return {
      status: "FAIL",
      exitCode: EXIT_CODES.FAIL,
      strict,
      roots,
      filesScanned,
      staticFilesScanned,
      secretsChecked: secrets.size,
      secretNames,
      hits,
      staticHits,
      summary: `FAIL: detected ${hits.length} secret value match(es) and ${staticHits.length} static client-bundle exposure(s) across ${filesScanned} files.`,
    };
  }

  if (secrets.size === 0) {
    return {
      status: "INCONCLUSIVE",
      exitCode: strict ? EXIT_CODES.INCONCLUSIVE_STRICT : EXIT_CODES.PASS,
      strict,
      roots,
      filesScanned,
      staticFilesScanned,
      secretsChecked: 0,
      secretNames: [],
      hits: [],
      staticHits: [],
      summary:
        `INCONCLUSIVE: scanned ${filesScanned} files (${staticFilesScanned} client static files passed static checks) for 0 configured secret values. ` +
        `Absence of unconfigured runtime secrets cannot be established without configured secret inputs` +
        (strict ? " (failing closed in --strict mode)." : "."),
    };
  }

  return {
    status: "PASS",
    exitCode: EXIT_CODES.PASS,
    strict,
    roots,
    filesScanned,
    staticFilesScanned,
    secretsChecked: secrets.size,
    secretNames,
    hits: [],
    staticHits: [],
    summary: `PASS: scanned ${filesScanned} files (${staticFilesScanned} client static files) against ${secrets.size} configured secret(s) (${secretNames.join(", ")}); 0 secret values or static client exposures found.`,
  };
}

function parseCliArgs(argv) {
  let strict = process.env.SCAN_KEYS_STRICT === "1" || process.env.SCAN_KEYS_STRICT === "true";
  let readDotenv = true;
  let json = false;
  const roots = [];
  for (const arg of argv) {
    if (arg === "--strict") strict = true;
    else if (arg === "--no-dotenv") readDotenv = false;
    else if (arg === "--json") json = true;
    else if (arg.startsWith("-")) {
      return { error: `Unknown flag: ${arg}. Supported flags: --strict, --no-dotenv, --json` };
    } else {
      roots.push(arg);
    }
  }
  return { strict, readDotenv, json, roots };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rawArgs = process.argv.slice(2);
  const parsed = parseCliArgs(rawArgs);
  if (parsed.error) {
    const errRes = {
      status: "ERROR",
      exitCode: EXIT_CODES.ERROR,
      strict:
        rawArgs.includes("--strict") ||
        process.env.SCAN_KEYS_STRICT === "1" ||
        process.env.SCAN_KEYS_STRICT === "true",
      roots: [],
      filesScanned: 0,
      staticFilesScanned: 0,
      secretsChecked: 0,
      secretNames: [],
      hits: [],
      staticHits: [],
      summary: parsed.error,
    };
    if (rawArgs.includes("--json")) {
      console.log(JSON.stringify(errRes, null, 2));
    } else {
      console.error(`STATUS: ERROR`);
      console.error(parsed.error);
    }
    process.exit(errRes.exitCode);
  }
  const { strict, readDotenv, json, roots } = parsed;
  const result = scanBuildForSecrets({ roots: roots.length > 0 ? roots : undefined, strict, readDotenv });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`STATUS: ${result.status}`);
    console.log(result.summary);
    for (const h of result.hits) {
      console.log(`FOUND secret value [${h.secretName}] in ${h.count} file(s): ${h.files.join(", ")}`);
    }
    for (const sh of result.staticHits) {
      console.log(`FOUND static exposure [${sh.pattern}] in ${sh.count} client file(s): ${sh.files.join(", ")}`);
    }
  }
  process.exit(result.exitCode);
}
