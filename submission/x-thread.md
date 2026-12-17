# X thread

Ten posts, then a single-post variant. `@zama`, `@BNBCHAIN` and `#ZamaDeveloperProgram` are in posts 1 and 10 and in
the single post. Replace `VIDEO_URL` in post 10 with the video link once it is uploaded.

**Character counts.** "X count" is what X counts: every link counts as 23 characters whatever its length (and
`VIDEO_URL` stands for one link). "Raw" is the plain length of the text as written. Every post is at most 280 by X's
count.

Do not write the MCP package's npm name (`@stipend/...`) in a post: X would turn it into a mention of an unrelated
account.

Images: `docs/img/*.png` are in the repository. The stills and the link-preview image are next to the video (folder
`stipend-media/stills/`, outside the repository): `og-image.png` is the site's own link-preview image
(https://stipend-theta.vercel.app/opengraph-image); `leak-lab-acl-refusal.png`, `pay-code.png` and
`who-decrypts-what.png` are clean screenshots of the live site; the others are frames of the recording or its cards, at
1920×948.

## 1/10  (X count 277, raw 295)

```text
Same 4.00 item, same seller bot. With a public allowance the agent paid 45.00. With a Stipend allowance, 4.00.

Stipend keeps an AI agent's spending limit encrypted on chain and enforces it there: @zama FHEVM on @BNBCHAIN testnet.

https://stipend-theta.vercel.app/leak-lab
#ZamaDeveloperProgram
```

Image: `og-image.png` (the site's link-preview image: 45.00 vs 4.00), or `docs/img/leak-lab.png`. If the link card already shows the preview image, attach nothing.

## 2/10  (X count 254, raw 254)

```text
The Leak Lab buys the same 4.00 item twice on BSC testnet. Same 50.00 budget, same scripted seller bot, same agent rule: pay any quote within budget.

Public ERC-20 allowance: paid 45.00.
Stipend allowance: paid 4.00.

Every transaction links to BscScan.
```

Image: `docs/img/leak-lab.png` (the Leak Lab with both columns).

## 3/10  (X count 274, raw 274)

```text
Why: allowance() and balanceOf() are free to read, so the bot quotes 90% of the ceiling.

Against Stipend it gets ciphertext handles, and its decryption attempt is refused by the Zama SDK's on-chain ACL check before anything reaches the relayer. So it quotes the list price.
```

Image: Still `leak-lab-acl-refusal.png` (the seller bot's box: handles, `ACL: seller may decrypt? false`, "Decryption refused").

## 4/10  (X count 268, raw 268)

```text
How it works:
1. The owner makes Stipend an operator of its confidential token for a few days. Funds stay in the wallet.
2. The browser encrypts a cap per payment and a budget per period.
3. pay() computes (fits both caps ? amount : 0) on ciphertexts. No revert on it.
```

Image: Still `pay-code.png` (the four steps and the `pay()` snippet on the landing page).

## 5/10  (X count 258, raw 258)

```text
Who decrypts what:
Owner + viewers: caps and spending
Agent: its own receipts, never its caps (ACL)
Merchant: what it received
Outsiders: nothing; to them an over-cap payment looks like any other

Still public: addresses, timing, payment counts, invoice ids.
```

Image: Still `who-decrypts-what.png` (the table on the landing page).

## 6/10  (X count 268, raw 268)

```text
Honest limits: caps can still be inferred by paying, since each receipt is the amount or 0. Each attempt counts against a public per-period limit; each success moves funds.

And on this test token an operator can move any amount until it expires: keep the grant short.
```

Image: None (or `leak-lab-ask-now.png`).

## 7/10  (X count 219, raw 219)

```text
For AI agents: an MCP server (stdio) with a hard price limit and a required merchant list.

On testnet a scripted MCP client paid the 1.50 quote; the 8.00 report was refused locally by its 2.00 limit, with nothing sent.
```

Image: Still `mcp-card.png` (the MCP card from the video).

## 8/10  (X count 272, raw 285)

```text
Try it on BSC testnet with a wallet: claim test cUSDC from the faucet, authorize Stipend for a few days, create an allowance for a demo agent, buy a 1.50 quote (delivered) and an 8.00 report (over the cap: 0 moves), then decrypt caps and spending.

https://stipend-theta.vercel.app/app
```

Image: `docs/img/demo-agent.png` and `docs/img/owner-console.png` (or the stills `agent-over-cap-moved-0.png` and `owner-decrypted.png` from the recording).

## 9/10  (X count 258, raw 258)

```text
Built to be checked: 109 contract tests incl. fork tests on chain 97, 204 SDK/web/MCP tests, CI on every push. No proxy, no admin, source on Sourcify.

Testnet only, not audited. Mainnet needs an audit, Zama on BNB mainnet and a real confidential stablecoin.
```

Image: Still `mainnet-readiness.png` (the card from the video).

## 10/10  (X count 189, raw 194)

```text
Code: https://github.com/kiencx/stipend
Live demo: https://stipend-theta.vercel.app
Video: VIDEO_URL

Built for the BNB Chain Privacy Hackathon, Zama track.
@zama @BNBCHAIN #ZamaDeveloperProgram
```

Image: None (the video link previews itself), or a native upload of the video (see the notes below).

## Single post  (X count 266, raw 284)

```text
A public allowance is a price tag: sellers read your agent's budget and charge up to it.

Stipend keeps it encrypted on chain: @zama FHEVM on @BNBCHAIN testnet. Same 4.00 item, public allowance paid 45.00, Stipend 4.00.

https://stipend-theta.vercel.app/leak-lab #ZamaDeveloperProgram
```

Image: `og-image.png` (or let the link card show it), or `docs/img/leak-lab.png`.

## Notes for posting

- Post 1 carries the hook and the live demo link; post 10 carries the repository, the live demo and the video link.
- The video is 2:59. A standard X account uploads videos of up to 2:20, so link the video (YouTube or similar) in post
  10, or attach a cut that ends before the MCP card if you prefer a native upload.
- Each claim in the thread is in the repository: 45.00 vs 4.00 and the scripted 90% bot (`docs/leak-lab-mcp.md`), the
  ACL check before the relayer (`docs/leak-lab-mcp.md`, `docs/threat-model.md`), who decrypts what, the limits and the
  operator's power (`docs/threat-model.md`), the MCP run (`docs/leak-lab-mcp.md`), the test counts (CI run of commit
  `c11b30b`: contract suite 109 incl. fork tests, SDK 129, web 52, MCP 23), no proxy/no admin and Sourcify
  (`contracts/README.md`, `docs/deployment.md`), the path to mainnet (README).
