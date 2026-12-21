# @stipend-protocol/sdk

ES modules for encrypted spending allowances and sealed-bid procurement on BNB Smart Chain Testnet (97). Requires Node.js 22.12+ for Node applications. This unaudited prototype is for test wallets and test tokens only.

```sh
npm install @stipend-protocol/sdk@0.1.0 viem@2.58.13
```

```js
import { STIPEND_CHAIN_ID, toBaseUnits } from '@stipend-protocol/sdk'
console.log(STIPEND_CHAIN_ID, toBaseUnits('2.40'))
```

Use @stipend-protocol/sdk/node for Node FHE helpers and @stipend-protocol/sdk/web for browsers. Keep private keys on the server or in a wallet. Never send a key to a model.

[Source and examples](https://github.com/kiencx/stipend) · [RFQ evidence](https://github.com/kiencx/stipend/blob/main/docs/qa/stipend-v4-codex-live/HOSTED-RFQ-6.md)
## Compatibility notes for 0.1.0

The project uses TypeScript strict mode with `skipLibCheck: true`. Checking dependency declarations with TypeScript 5.9.3 reports errors in @zama-fhe/sdk 3.9.2, including a missing `operation` property even with its optional ethers and TanStack peers installed. This affects declaration checking. The Stipend client and MCP server run as ES modules.
For browser builds we tested Vite. When using esbuild directly, set `platform: "browser"`, `format: "esm"` and `external: ["node:url"]` for the Node-only fallback in @fhevm/sdk.
