import { defineConfig } from "vite";

// COOP/COEP headers are OFF by default: the check proves the SDK works without cross-origin isolation (single-
// threaded WASM). Set STIPEND_COI=1 to serve with them and compare (multi-threaded TFHE needs SharedArrayBuffer).
const coi = process.env.STIPEND_COI === "1"
  ? { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
  : {};

export default defineConfig({
  server: { port: 4317, strictPort: true, headers: coi },
  preview: { port: 4318, strictPort: true, headers: coi },
  build: { target: "es2022", sourcemap: false, chunkSizeWarningLimit: 20_000 },
  worker: { format: "es" },
});
