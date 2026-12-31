# Concordium Agent Wallet test build

The Concordium Browser Wallet with the Agent Wallet, packaged as a separate test extension. It is not a Concordium release, it is not in the Chrome Web Store and it has not been audited.

-   `extension` is the browser wallet. Load it unpacked in Chrome.
-   `agent-companion` is the local MCP companion. It needs Node 22.16 or newer.

## Before you start

-   Use a new Chrome profile and a new recovery phrase. Do not restore your main wallet.
-   Keep both folders in a permanent place. Moving them changes the extension ID and breaks the connection.
-   Run the Testnet round first. On Mainnet, fund the agent account with a small amount only.

## Install in Chrome

1. Open `chrome://extensions` and turn on **Developer mode** at the top right.
2. Select **Load unpacked** and choose the `extension` folder.
3. Check that the card says **Concordium Agent Wallet (test build)**. Copy its ID.
4. Select the puzzle icon in the toolbar and pin the wallet.

Chrome does not update an unpacked extension. For a new version, replace the contents of the same folder and select the reload arrow on the card.

## Install the companion

Open a terminal in `agent-companion`. For another browser add `chromium`, `brave` or `edge` after the ID.

```sh
node live-verify.cjs
node live.cjs install YOUR_EXTENSION_ID
node live.cjs start
```

Leave the terminal open.

## Pair and pay

1. In the wallet, choose the network and create an identity and two accounts. Fund the second one. It pays for the agent.
2. Select the robot icon, choose the paying account, allow the local connection and enter the code from the terminal.
3. Set the limits and the accounts it may pay.
4. Connect your agent with the command the installer printed.
5. Ask the agent: "Call get_budget, then propose a payment of 1 CCD to MY_OTHER_ADDRESS for order test-1 with origin https://example.com."
6. Approve it in the wallet, then ask for `payment_status`. Only `finalized` means paid.

## Stop and remove

Ctrl+C stops the companion. **Revoke access** in the wallet disconnects the agent. To remove everything, move your funds out, select **Remove** on the extension card and delete `~/.concordium-agent-wallet` and both folders. Removing the extension deletes the wallet from this browser, so keep the recovery phrase until the accounts are empty.

## Not tested yet

The build was tested in Chromium on Linux against a simulated node. No payment has been made on the real Testnet or Mainnet with it. The Windows and macOS installers have not been run.
