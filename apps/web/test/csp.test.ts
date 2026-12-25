import { describe, expect, it } from "vitest";
import { buildCsp, isolationHeaders } from "@/lib/csp";

describe("CSP", () => {
  const csp = buildCsp("abc123");
  const dir = (name: string) => csp.split("; ").find((d) => d.startsWith(`${name} `))!.split(" ").slice(1);

  it("allows exactly the SDK's network endpoints", () => {
    expect(dir("connect-src").sort()).toEqual(
      [
        "'self'",
        "data:",
        "https://bsc-testnet-rpc.publicnode.com",
        "https://bsc-prebsc-dataseed.bnbchain.org",
        "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
        "https://bsc-testnet.drpc.org",
        "https://relayer.testnet.zama.org",
        "https://zama-mpc-testnet-public-efd88e2b.s3.eu-west-1.amazonaws.com",
        "https://ethereum-sepolia-rpc.publicnode.com",
      ].sort(),
    );
  });

  it("uses a nonce, allows WASM compilation but no eval, and blob workers", () => {
    expect(dir("script-src")).toEqual(["'self'", "'nonce-abc123'", "'strict-dynamic'", "'wasm-unsafe-eval'"]);
    expect(dir("worker-src")).toEqual(["'self'", "blob:"]);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(dir("frame-ancestors")).toEqual(["'none'"]);
    expect(dir("object-src")).toEqual(["'none'"]);
  });

  it("dev mode adds eval (React dev tools) and HMR websockets only", () => {
    const dev = buildCsp("n", { dev: true });
    expect(dev).toContain("'unsafe-eval'");
    expect(dev).toContain("ws:");
  });

  it("cross-origin isolation is on by default and can be turned off", () => {
    expect(isolationHeaders(undefined)).toEqual({ "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "credentialless" });
    expect(isolationHeaders("off")).toEqual({});
  });
});
