# Concordium Agent Wallet test build

The Concordium Browser Wallet with the Agent Wallet, packaged as a separate test extension. It is not a Concordium release, it is not in the Chrome Web Store and it has not been audited.

## Install the wallet

1. Put this folder somewhere permanent. Chrome runs the wallet from here.
2. Add a new profile in Chrome. The test wallet then stays apart from your main wallet.
3. Open `chrome://extensions` and turn on **Developer mode** at the top right.
4. Select **Load unpacked** and choose the `extension` folder. The card must say **Concordium Agent Wallet (test build)**.
5. Open the wallet from the puzzle icon in the toolbar. Create a new wallet with a new recovery phrase. Do not restore your main wallet.
6. Start on Testnet. Create a second account for the agent and fund it with only what it may spend, plus about 7.5 CCD in network fees for each payment. The wallet shows the exact fee before you pay by hand. Fees count towards the daily and lifetime limits.

## Connect your agent

1. In the wallet, select the robot icon and then **Copy instructions**.
2. Paste them into the AI agent on this computer. It does the rest. It may ask before it runs a command.
3. Open the wallet again and select **Approve connection**.

The agent must be able to run commands on your computer. In Claude Desktop use the Code tab. Chats that run only in a browser cannot do it.

Ask the agent for a payment, for example "Pay 1 CCD to MY_OTHER_ADDRESS". The request appears in the wallet and you select **Pay** or **Decline**.

## Let it pay by itself

This is off until you choose it. Select **Change limits** before you approve the connection, or **Edit limits** later. Set **When the agent wants to pay** to **Pay automatically within the limits**, enter the allowed recipients and confirm with your wallet passcode.

The wallet then pays every request that fits, also when its window is closed. The icon shows **AUTO**. Everything else is declined. After a pause or a restart of Chrome, open the wallet and select **Turn on automatic payments**. Nobody checks these payments before they are sent, so keep only what the agent may spend in its account.

## Update

Chrome does not update an unpacked extension. Replace the contents of the same folder and select the reload arrow on the extension card. A restart of Chrome is not enough. Then copy and paste the instructions again. Your accounts stay.

## Stop and remove

**Pause agent** and **Revoke access** in the wallet take effect at once. To remove everything, move your funds out, select **Remove** on the extension card and ask your agent to remove the `concordium-agent-wallet` MCP server. Then restart the computer and delete `.concordium-agent-wallet` in your home folder and this folder. Removing the extension deletes the wallet from this browser, so keep the recovery phrase until the accounts are empty.

## What has been tested

On 31 December 2026 this build made six real CCD payments on the public Concordium Testnet, in Chromium on Linux with Claude Code as the agent. The test computer could not open the port of the Testnet node, so the wallet reached the chain through a local adapter to Concordium's public wallet proxy.

Not tested yet: a payment on Mainnet, a direct connection from the Agent Wallet to a node, token payments on a public network, setup on Windows or macOS, and other agents.
