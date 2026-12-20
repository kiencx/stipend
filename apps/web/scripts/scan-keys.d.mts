export declare const DEFAULT_ENV_PATH: string;
export declare const DEFAULT_BUILD_ROOT: string;
export declare const EXIT_CODES: Readonly<{
  PASS: 0;
  FAIL: 1;
  INCONCLUSIVE_STRICT: 2;
  ERROR: 3;
}>;

export interface SecretScanOptions {
  readonly roots?: readonly string[];
  readonly env?: Record<string, string | undefined>;
  readonly envPath?: string;
  readonly readDotenv?: boolean;
  readonly strict?: boolean;
  readonly checkStaticClientExposure?: boolean;
}

export interface SecretScanResult {
  readonly status: "PASS" | "FAIL" | "INCONCLUSIVE" | "ERROR";
  readonly exitCode: 0 | 1 | 2 | 3;
  readonly strict: boolean;
  readonly roots: readonly string[];
  readonly filesScanned: number;
  readonly staticFilesScanned: number;
  readonly secretsChecked: number;
  readonly secretNames: readonly string[];
  readonly hits: readonly { readonly secretName: string; readonly count: number; readonly files: readonly string[] }[];
  readonly staticHits: readonly { readonly pattern: string; readonly count: number; readonly files: readonly string[] }[];
  readonly summary: string;
}

export declare function scanBuildForSecrets(options?: SecretScanOptions): SecretScanResult;
