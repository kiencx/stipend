/**
 * L-01 Regression Suite — Honest Secret Scanner Classification, Strict Mode, Synthetic Canaries & Static Client Checks.
 *
 * Uses strictly isolated temporary directories (`os.tmpdir()`) and non-sensitive synthetic test values only.
 * NEVER reads, copies, or displays any real `.env` file.
 */
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EXIT_CODES, scanBuildForSecrets } from "../scripts/scan-keys.mjs";

const SCAN_SCRIPT = resolve(__dirname, "../scripts/scan-keys.mjs");

// Non-sensitive synthetic canaries (clearly dummy test fixtures, never real keys)
const SYNTH_MERCHANT_KEY = `0x${"a1b2c3d4".repeat(8)}`;
const SYNTH_OPERATOR_KEY = `0x${"deadbeef".repeat(8)}`;
const SYNTH_KV_TOKEN = "UpstashSyntheticTokenWithLettersGtoZ987654";
const SYNTH_API_KEY = "EtherscanSyntheticApiKeyValue1234567890";
const SYNTH_INVOICE_KEY_48B = `0x${"99887766".repeat(12)}`;
const SYNTH_DERIVED_INVOICE_KEY = createHmac("sha256", Buffer.from(SYNTH_MERCHANT_KEY.slice(2), "hex"))
  .update("stipend/demo-merchant/invoice-key/v1")
  .digest("hex");

// Public non-secret 64-hex values (tx hashes, FHE ciphertext handles, specHash, addresses, ABI data)
const PUBLIC_TX_HASH = `0x${"8d178b87".repeat(8)}`;
const PUBLIC_FHE_HANDLE = `0x${"12345678".repeat(8)}`;
const PUBLIC_ADDRESS = "0xD8505C19d13F09D05fa44D1b838557B9fc85898D";

const tempDirs: string[] = [];

function makeBuildFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "stipend-l01-scan-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "static", "chunks"), { recursive: true });
  mkdirSync(join(dir, "server"), { recursive: true });
  writeFileSync(
    join(dir, "static", "chunks", "app.js"),
    `export const tx = "${PUBLIC_TX_HASH}"; export const handle = "${PUBLIC_FHE_HANDLE}"; export const rfq = "${PUBLIC_ADDRESS}";`,
  );
  // Server-only route legitimately reading process.env.MERCHANT_PRIVATE_KEY MUST NOT trigger client-bundle false positive!
  writeFileSync(
    join(dir, "server", "route.js"),
    `export const k = process.env.MERCHANT_PRIVATE_KEY; export const abi = [{ name: "settle", type: "function" }];`,
  );
  return dir;
}

function runScannerCli(args: string[], extraEnv: Record<string, string> = {}): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [SCAN_SCRIPT, ...args], {
      env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", ...extraEnv },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return {
      code: err.status ?? 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
    };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("L-01: Honest build secret scanner (PASS / FAIL / INCONCLUSIVE / ERROR)", () => {
  it("1. classifies 0 configured secrets as INCONCLUSIVE (exit 0 default, exit 2 in --strict and SCAN_KEYS_STRICT=1)", () => {
    const buildDir = makeBuildFixture();

    const nonStrict = scanBuildForSecrets({ roots: [buildDir], env: {}, readDotenv: false, strict: false });
    expect(nonStrict.status).toBe("INCONCLUSIVE");
    expect(nonStrict.exitCode).toBe(0);
    expect(nonStrict.secretsChecked).toBe(0);
    expect(nonStrict.filesScanned).toBe(2);
    expect(nonStrict.staticFilesScanned).toBe(1);

    const strictRes = scanBuildForSecrets({ roots: [buildDir], env: {}, readDotenv: false, strict: true });
    expect(strictRes.status).toBe("INCONCLUSIVE");
    expect(strictRes.exitCode).toBe(EXIT_CODES.INCONCLUSIVE_STRICT);

    expect(runScannerCli(["--no-dotenv", buildDir]).code).toBe(0);
    expect(runScannerCli(["--strict", "--no-dotenv", buildDir]).code).toBe(2);
    expect(runScannerCli(["--no-dotenv", buildDir], { SCAN_KEYS_STRICT: "1" }).code).toBe(2);
  });

  it("2. returns ERROR (exit 3) on missing build dir, empty dir, unreadable .env, and unknown CLI flags (fail-closed)", () => {
    const missing = join(tmpdir(), `stipend-missing-${Date.now()}`);
    expect(scanBuildForSecrets({ roots: [missing], env: { MERCHANT_PRIVATE_KEY: SYNTH_MERCHANT_KEY }, readDotenv: false })).toMatchObject({
      status: "ERROR",
      exitCode: 3,
    });
    expect(runScannerCli(["--strict", "--no-dotenv", missing], { MERCHANT_PRIVATE_KEY: SYNTH_MERCHANT_KEY }).code).toBe(3);

    const emptyDir = mkdtempSync(join(tmpdir(), "stipend-l01-empty-"));
    tempDirs.push(emptyDir);
    expect(scanBuildForSecrets({ roots: [emptyDir], env: { MERCHANT_PRIVATE_KEY: SYNTH_MERCHANT_KEY }, readDotenv: false })).toMatchObject({
      status: "ERROR",
      exitCode: 3,
    });

    // Unreadable envPath (directory passed as .env) -> ERROR
    const buildDir = makeBuildFixture();
    expect(scanBuildForSecrets({ roots: [buildDir], env: {}, readDotenv: true, envPath: emptyDir })).toMatchObject({
      status: "ERROR",
      exitCode: 3,
    });

    // Misspelled CLI flag fails closed (exit 3) rather than silently running non-strict!
    const badFlag = runScannerCli(["--strcit", "--no-dotenv", buildDir]);
    expect(badFlag.code).toBe(3);
    expect(badFlag.stdout).toBe("");
    expect(badFlag.stderr).toContain("STATUS: ERROR");
    expect(badFlag.stderr).toContain("Unknown flag");

    // With --json, unknown CLI flag emits structured JSON ERROR payload to stdout and exits 3!
    const badFlagJson = runScannerCli(["--json", "--strcit", buildDir], { SCAN_KEYS_STRICT: "true" });
    expect(badFlagJson.code).toBe(3);
    expect(JSON.parse(badFlagJson.stdout)).toMatchObject({
      status: "ERROR",
      exitCode: 3,
      strict: true,
    });
  });

  it("3. passes clean fixture with public tx hashes, FHE handles, addresses, ABIs, and server-side env reads without false positives", () => {
    const buildDir = makeBuildFixture();
    const clean = runScannerCli(["--strict", "--no-dotenv", "--json", buildDir], {
      MERCHANT_PRIVATE_KEY: SYNTH_MERCHANT_KEY,
      STIPEND_OPERATOR_PRIVATE_KEY: SYNTH_OPERATOR_KEY,
      KV_REST_API_TOKEN: SYNTH_KV_TOKEN,
      ETHERSCAN_API_KEY: SYNTH_API_KEY,
    });
    expect(clean.code).toBe(0);
    const json = JSON.parse(clean.stdout) as { status: string; secretsChecked: number; staticFilesScanned: number };
    expect(json.status).toBe("PASS");
    expect(json.secretsChecked).toBe(5); // 4 vars + derived invoice key
    expect(json.staticFilesScanned).toBe(1);
    expect(clean.stdout).not.toContain(SYNTH_MERCHANT_KEY.slice(2));
    expect(clean.stdout).not.toContain(SYNTH_KV_TOKEN);
  });

  it("4. detects direct, uppercase/bare-hex, 48-byte invoice key, non-hex token, and Next.js-inlined NEXT_PUBLIC_* secret values without printing any secret", () => {
    // Uppercase bare hex (no 0x) matched against 0x-prefixed key; JSON output contains ZERO secret value!
    const dir1 = makeBuildFixture();
    writeFileSync(join(dir1, "static", "chunks", "leak.js"), `const k = "${SYNTH_OPERATOR_KEY.slice(2).toUpperCase()}";`);
    const leak1 = runScannerCli(["--strict", "--no-dotenv", "--json", dir1], {
      STIPEND_OPERATOR_PRIVATE_KEY: SYNTH_OPERATOR_KEY,
    });
    expect(leak1.code).toBe(1);
    expect(JSON.parse(leak1.stdout)).toMatchObject({ status: "FAIL" });
    expect(leak1.stdout + leak1.stderr).not.toContain(SYNTH_OPERATOR_KEY.slice(2));
    expect(leak1.stdout + leak1.stderr).not.toContain(SYNTH_OPERATOR_KEY.slice(2).toUpperCase());

    // 48-byte 0x-prefixed MERCHANT_INVOICE_KEY leaked as bare hex + KV_REST_API_TOKEN leaked
    const dir2 = makeBuildFixture();
    writeFileSync(join(dir2, "server", "leak2.js"), `const a = "${SYNTH_INVOICE_KEY_48B.slice(2)}"; const b = "${SYNTH_KV_TOKEN}";`);
    const res2 = scanBuildForSecrets({
      roots: [dir2],
      env: { MERCHANT_INVOICE_KEY: SYNTH_INVOICE_KEY_48B, KV_REST_API_TOKEN: SYNTH_KV_TOKEN },
      readDotenv: false,
      strict: true,
    });
    expect(res2.status).toBe("FAIL");
    expect(res2.hits.map((h) => h.secretName).sort()).toEqual(["KV_REST_API_TOKEN", "MERCHANT_INVOICE_KEY"]);

    // H-01: Next.js build-time inlined NEXT_PUBLIC_MERCHANT_PRIVATE_KEY (variable name removed, literal value inlined!) -> FAIL!
    const dir3 = makeBuildFixture();
    writeFileSync(join(dir3, "static", "chunks", "inlined.js"), `const x = "${SYNTH_MERCHANT_KEY}";`);
    const res3 = scanBuildForSecrets({
      roots: [dir3],
      env: { NEXT_PUBLIC_MERCHANT_PRIVATE_KEY: SYNTH_MERCHANT_KEY, STIPEND_OPERATOR_PRIVATE_KEY: SYNTH_OPERATOR_KEY },
      readDotenv: false,
      strict: true,
    });
    expect(res3.status).toBe("FAIL");
    expect(res3.hits.some((h) => h.secretName === "NEXT_PUBLIC_MERCHANT_PRIVATE_KEY")).toBe(true);
  });

  it("5. detects derived HMAC invoice key from both MERCHANT_PRIVATE_KEY and whitespace-fallback SPIKE_MERCHANT_PRIVATE_KEY", () => {
    const dir = makeBuildFixture();
    writeFileSync(join(dir, "server", "derived.js"), `const inv = "${SYNTH_DERIVED_INVOICE_KEY}";`);

    const r1 = runScannerCli(["--strict", "--no-dotenv", dir], { MERCHANT_PRIVATE_KEY: SYNTH_MERCHANT_KEY });
    expect(r1.code).toBe(1);
    expect(r1.stdout).toContain("derived invoice key");
    expect(r1.stdout + r1.stderr).not.toContain(SYNTH_DERIVED_INVOICE_KEY);

    const r2 = scanBuildForSecrets({
      roots: [dir],
      env: { MERCHANT_PRIVATE_KEY: "   ", SPIKE_MERCHANT_PRIVATE_KEY: SYNTH_MERCHANT_KEY },
      readDotenv: false,
      strict: true,
    });
    expect(r2.status).toBe("FAIL");
    expect(r2.hits.some((h) => h.secretName === "derived invoice key")).toBe(true);
  });

  it("6. catches ALL static client-bundle exposure rules including direct .next/static root, base64 KV tokens, PEM headers & bracket syntax", () => {
    const dir = makeBuildFixture();
    writeFileSync(
      join(dir, "static", "chunks", "bad-client.js"),
      [
        `const a = process.env["MERCHANT_INVOICE_KEY"];`,
        `const b = { "KV_REST_API_TOKEN": "${SYNTH_KV_TOKEN}" };`,
        `const c = "-----BEGIN PRIVATE KEY-----";`,
        `const d = "NEXT_PUBLIC_MERCHANT_PRIVATE_KEY";`,
      ].join("\n"),
    );

    // Scanning root AND scanning `<buildDir>/static` directly MUST BOTH run static checks and FAIL!
    const fromRoot = scanBuildForSecrets({ roots: [dir], env: {}, readDotenv: false });
    expect(fromRoot.status).toBe("FAIL");
    expect(fromRoot.staticHits.map((h) => h.pattern).sort()).toEqual([
      "next_public_secret_env",
      "pem_private_key_header",
      "server_only_env_read_in_client_chunk",
      "server_secret_assignment_in_client",
    ]);

    const fromStaticDirectly = scanBuildForSecrets({ roots: [join(dir, "static")], env: {}, readDotenv: false });
    expect(fromStaticDirectly.status).toBe("FAIL");
    expect(fromStaticDirectly.staticFilesScanned).toBe(2);
    expect(fromStaticDirectly.staticHits.length).toBe(4);
  });

  it("7. loads isolated temp .env without undefined/empty env clobber and skips circular/dangling symlinks safely", () => {
    const dir = makeBuildFixture();
    const envDir = mkdtempSync(join(tmpdir(), "stipend-l01-env-"));
    tempDirs.push(envDir);
    const tempEnvFile = join(envDir, ".env.synthetic");
    writeFileSync(tempEnvFile, `MERCHANT_PRIVATE_KEY=${SYNTH_MERCHANT_KEY}\n`);

    // Undefined / empty override must NOT clobber temp .env!
    const loaded = scanBuildForSecrets({
      roots: [dir],
      envPath: tempEnvFile,
      readDotenv: true,
      env: { MERCHANT_PRIVATE_KEY: undefined, STIPEND_OPERATOR_PRIVATE_KEY: "" },
      strict: true,
    });
    expect(loaded.status).toBe("PASS");
    expect(loaded.secretsChecked).toBe(2); // MERCHANT_PRIVATE_KEY + derived invoice key

    // Circular and dangling symlinks inside build output must be skipped safely without crashing or hiding real leaks!
    writeFileSync(join(dir, "static", "chunks", "real-leak.js"), `const leak = "${SYNTH_MERCHANT_KEY}";`);
    symlinkSync(dir, join(dir, "static", "loop-link"));
    symlinkSync(join(dir, "does-not-exist"), join(dir, "static", "dangling-link"));
    const withLinks = scanBuildForSecrets({
      roots: [dir],
      envPath: tempEnvFile,
      readDotenv: true,
      env: {},
      strict: true,
    });
    expect(withLinks.status).toBe("FAIL");
    expect(withLinks.hits.some((h) => h.secretName === "MERCHANT_PRIVATE_KEY")).toBe(true);
  });
});
