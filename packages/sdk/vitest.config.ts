import { defineConfig } from "vitest/config";

// Two projects:
//   unit     no network at all (mocked chain, mocked FHE). `pnpm test`.
//   network  talks to BSC testnet (chain 97), the Zama relayer and Sepolia (key verification). `pnpm test:network`.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["test/**/*.test.ts"],
          exclude: ["test/**/*.network.test.ts"],
          environment: "node",
        },
      },
      {
        test: {
          name: "network",
          include: ["test/**/*.network.test.ts"],
          environment: "node",
          testTimeout: 180_000,
          hookTimeout: 180_000,
        },
      },
    ],
  },
});
