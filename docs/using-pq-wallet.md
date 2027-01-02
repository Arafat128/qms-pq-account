# Using PQ Wallet v1.3.2

PQ Wallet v1.3.2 is for Chrome and Microsoft Edge on **QMS Testnet 2** (chain ID 19480). You can check the installed version at the bottom of **Settings**. New accounts use the live v2.4 factory. Existing v2.2 accounts keep working, and the guided move to v2.4 is available from Accounts.

**Update to v1.2.1 before rotating keys.**

## Install

PQ Wallet is distributed as a downloadable extension from [GitHub Releases](https://github.com/Arafat128/qms-pq-account/releases/tag/v1.3.2).

1. Download [pq-wallet-extension-v1.3.2.zip](https://github.com/Arafat128/qms-pq-account/releases/download/v1.3.2/pq-wallet-extension-v1.3.2.zip) from the [PQ Wallet v1.3.2 release](https://github.com/Arafat128/qms-pq-account/releases/tag/v1.3.2) and extract it to a folder you will keep.
2. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the extracted folder containing `manifest.json`.
5. Create or restore your wallet. To update an existing installation, back up your wallet first, replace the files in the same extension folder with the new release, and click **Reload** on the extension's card. Don't remove the extension, because removing it deletes its local browser data.

## Swap tokens on QWAP

1. On **Home**, click **Swap**.
2. Choose the token to swap from and the token to receive. The five supported built-in tokens are **WQMS, USDC, USDT, WETH and WBTC**.
3. Enter an amount. The wallet gets a live quote and compares the direct route with the route through WQMS, choosing the one with the higher output. A swap to or from WQMS uses the direct route.
4. Choose slippage: **0.1%**, **0.5%** (default) or **1%**. Slippage is how much less than the quoted amount you are willing to receive.
5. Review the exact estimated output, the route and **Minimum received**. If the swap would return less than that minimum, it fails.
6. Confirm and sign. If the QWAP router needs permission to spend your tokens, the wallet first approves **exactly the amount being swapped**, then sends the swap as a separate transaction. If the existing allowance is already sufficient, it sends only the swap. Each transaction signs with a one-time LMS key, and each can incur network fees.

**Limits:** The swap screen supports only these five built-in tokens on QMS Testnet 2. It does not swap native QMS directly; wrap native QMS into **WQMS** first, outside the swap screen. Custom tokens cannot be swapped here. A swap also needs available liquidity, and the wallet refuses amounts so small that the minimum received would be zero.

## Balances

- When you open the wallet, it shows the last cached balance for the active account immediately, marked **Updating…**, while it checks the network. If there is no cached balance, it shows **Loading…**.
- The wallet combines balance requests and automatically retries temporary network errors, such as timeouts and rate limits. If loading still fails, it shows an error or keeps the last known balance and offers **Retry**.
- Cached balances are kept only for the current browser session and are cleared when the wallet locks.
- Home displays balances with **up to six decimal places**, dropping trailing zeros. A positive balance smaller than 0.000001 appears as `<0.000001`. Hover over a balance to see its full value. Send and **Max** always use exact amounts.

## Open in tab

Click **Open in tab** in the popup header to open PQ Wallet in a separate browser tab, with the wallet centered on the page.

## Fixes before the v1.2.0 release

- The wallet refuses a swap if the minimum received would be zero.
- The wallet shows when an approval is still waiting for confirmation. If the approval succeeds but the swap fails, it says so and warns that the router approval may remain.
- Swap estimates, minimum received, confirmation screens and new swap entries in Activity show exact amounts.
- Switching accounts clears the previous account's swap balances, shows any error loading the new balances, and offers Retry.
- Swap review errors describe the cause, such as a network failure, timeout or rate limit.
- Locking the wallet clears cached balances, including balances from requests that finish after locking.
- An older balance request cannot overwrite a newer balance after a transaction, and an open wallet keeps the latest known balance if a refresh fails.
