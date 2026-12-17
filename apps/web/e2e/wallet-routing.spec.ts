// Every wallet call goes to the wallet the user picked (chain 97, one faucet transaction and one permit signature).
//
// Two EIP-6963 wallets with DIFFERENT accounts. "Binance Wallet" owns window.ethereum, is already authorized for this
// site and was the last choice (so the app reconnects it on load); the user switches to "MetaMask" in the picker. A request that
// reaches the wrong wallet is refused with EIP-1193 error 4100, like the real extensions do. The test claims the faucet
// (eth_sendTransaction) and decrypts the balance (eth_signTypedData_v4), then asserts that both reached MetaMask and
// that Binance Wallet received no transaction or signature request at all.
//
// The MetaMask account is a fresh throwaway key funded with 0.0015 tBNB by the deployer key (root .env); what is left is
// swept back at the end, also on failure.
import { join } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { createPublicClient, createWalletClient, formatEther, http, parseEther } from "viem";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";
import { injectWallet } from "./wallet";

const HERE = dirname(fileURLToPath(import.meta.url));
process.loadEnvFile(join(HERE, "../../../.env"));
const FUNDER_KEY = process.env.DEPLOYER_PRIVATE_KEY as Hex;
const RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const GAS_PRICE = 120_000_000n;

test("transactions and permits reach the picked wallet, not window.ethereum", async ({ page }) => {
  const transport = http(RPC, { timeout: 60_000 });
  const pub = createPublicClient({ chain: bscTestnet, transport });
  const funder = createWalletClient({ account: privateKeyToAccount(FUNDER_KEY), chain: bscTestnet, transport });
  const pickedKey = generatePrivateKey();
  const picked = createWalletClient({ account: privateKeyToAccount(pickedKey), chain: bscTestnet, transport });
  const otherKey = generatePrivateKey();

  const fundTx = await funder.sendTransaction({ to: picked.account.address, value: parseEther("0.0015"), gasPrice: GAS_PRICE });
  await pub.waitForTransactionReceipt({ hash: fundTx });

  const binance = { name: "Binance Wallet", rdns: "com.binance.wallet", key: otherKey };
  const metamask = { name: "MetaMask", rdns: "io.metamask", key: pickedKey };
  const w = await injectWallet(page, pickedKey, RPC, [binance, metamask]);
  let sweepTx: Hex | undefined;
  try {
    // Authorize Binance Wallet first, as a previous visit would have.
    await page.goto("/app");
    await page.evaluate(async () => {
      const eth = (window as unknown as { ethereum: { request(a: { method: string }): Promise<unknown> } }).ethereum;
      await eth.request({ method: "eth_requestAccounts" });
      // ...and the user picked it last time, so the app reconnects it on load.
      localStorage.setItem("stipend.wallet.lastConnector.v1", "com.binance.wallet");
    });
    await page.reload();

    const main = page.getByRole("main");
    // wagmi reconnected Binance Wallet; switch to MetaMask through the picker.
    const header = page.getByRole("banner");
    // The app must have reconnected Binance Wallet, the last choice.
    await expect(header.getByTestId("wallet-address")).toBeVisible({ timeout: 30_000 });
    await expect(header.getByTestId("wallet-address")).not.toContainText(picked.account.address.slice(0, 6));
    {
      await header.getByTestId("wallet-address").click();
      await page.getByRole("menuitem", { name: "Disconnect and choose another" }).click();
    }
    await page.getByTestId("wallet-picker").getByRole("menuitem", { name: /MetaMask/ }).click();
    await expect(header.getByTestId("wallet-address")).toContainText(picked.account.address.slice(0, 6));
    await header.getByTestId("wallet-address").click();
    await expect(page.getByTestId("wallet-name")).toHaveText("via MetaMask");
    await page.keyboard.press("Escape");

    const sentBefore = (w.usedBy.get(binance.rdns) ?? []).length;
    await main.getByRole("button", { name: "Claim test funds" }).click();
    await expect(main.getByTestId("faucet-cooldown")).toBeVisible({ timeout: 120_000 });
    const decrypt = main.getByRole("button", { name: "Decrypt balance" });
    await expect(decrypt).toBeVisible({ timeout: 60_000 });
    await decrypt.click();
    // Revealed: the button goes away and the balance shows the decrypted amount.
    await expect(decrypt).toBeHidden({ timeout: 120_000 });
    await expect(main.locator("dd", { hasText: "100.00" })).toBeVisible();

    const mm = w.usedBy.get(metamask.rdns) ?? [];
    const bn = (w.usedBy.get(binance.rdns) ?? []).slice(sentBefore);
    expect(mm).toContain("eth_sendTransaction");
    expect(mm).toContain("eth_signTypedData_v4");
    expect(bn.filter((m) => /^(eth_sendTransaction|eth_signTypedData_v4|personal_sign|eth_sign)$/.test(m))).toEqual([]);
    expect(w.log.filter((l) => l.error && /sendTransaction|signTypedData/.test(l.method))).toEqual([]);
    console.log(JSON.stringify({ picked: picked.account.address, metamaskMethods: mm, binanceMethodsAfterSwitch: bn, txs: w.txs }, null, 2));
  } finally {
    const bal = await pub.getBalance({ address: picked.account.address });
    const fee = 21_000n * GAS_PRICE;
    if (bal > fee) {
      sweepTx = await picked.sendTransaction({ to: funder.account.address, value: bal - fee, gasPrice: GAS_PRICE });
      await pub.waitForTransactionReceipt({ hash: sweepTx });
    }
    console.log(JSON.stringify({ fundTx, sweepTx, sweptBack: formatEther(bal > fee ? bal - fee : 0n) }));
  }
});
