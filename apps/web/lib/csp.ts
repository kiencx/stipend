// Content-Security-Policy for every page. Built per request in proxy.ts with a fresh nonce (Next.js applies it to its
// own scripts). What the Zama SDK needs, measured while building the SDK and the web app (docs/web-app.md):
//   connect-src  the chain-97 RPC and its public fallbacks (lib/transport.ts), the Zama relayer, Zama's key bucket (FHE public key and CRS), the Sepolia RPC (the
//                bscTestnet preset verifies the FHE key against KMSGeneration on Sepolia), and `data:` (the SDK
//                decodes its embedded WASM with fetch("data:...") when allowed, else a slower atob loop).
//   script-src   'wasm-unsafe-eval' to compile the TFHE/KMS WebAssembly. No 'unsafe-eval'.
//   worker-src   blob: (the encryption worker and the TFHE thread pool are spawned from blob URLs) and 'self'.
import { KEY_BUCKET_URL, LOGS_FALLBACK_URL, RELAYER_URL, RPC_FALLBACK_URLS, RPC_URL, SEPOLIA_RPC_URL } from "./endpoints";

function origin(url: string): string {
  return new URL(url).origin;
}

export function buildCsp(nonce: string, opts: { dev?: boolean } = {}): string {
  const connect = ["'self'", "data:", ...new Set([RPC_URL, ...RPC_FALLBACK_URLS, LOGS_FALLBACK_URL, RELAYER_URL, KEY_BUCKET_URL, SEPOLIA_RPC_URL].map(origin))];
  if (opts.dev) connect.push("ws:"); // Next.js dev server HMR
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", "'wasm-unsafe-eval'", ...(opts.dev ? ["'unsafe-eval'"] : [])],
    "worker-src": ["'self'", "blob:"],
    "connect-src": connect,
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:"],
    "font-src": ["'self'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
  return Object.entries(directives)
    .map(([k, v]) => `${k} ${v.join(" ")}`)
    .join("; ");
}

/** Cross-origin isolation: lets the TFHE WASM use threads (encryption ~6 s instead of ~10 s, measured in the web app).
 *  `credentialless` instead of `require-corp`: cross-origin no-cors subresources still load (without cookies), and
 *  browsers without support (Safari) simply stay non-isolated and encrypt single-threaded. Opt out with
 *  STIPEND_CROSS_ORIGIN_ISOLATION=off. */
export function isolationHeaders(env: string | undefined = process.env.STIPEND_CROSS_ORIGIN_ISOLATION): Record<string, string> {
  if (env === "off") return {};
  return {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "credentialless",
  };
}

/** Headers sent with every response besides the CSP. */
export const BASE_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "X-Frame-Options": "DENY",
};
