# Agent OS Wallet test build

A wallet for you and your AI agents, based on the Concordium Browser Wallet. It is not a Concordium release, it is not in the Chrome Web Store and it has not been audited.

## Install the wallet

1. Put this folder somewhere permanent. Chrome runs the wallet from here.
2. Open `chrome://extensions` and turn on **Developer mode** at the top right.
3. Select **Load unpacked** and choose the `extension` folder. The card must say **Agent OS Wallet**.
4. Open the wallet from the puzzle icon in the toolbar. Create a new wallet with a new recovery phrase. Do not restore your main wallet.
5. Start on Testnet. Create a second account for the agent and fund it with only what it may spend, plus about 7.5 CCD in network fees for each payment. The wallet shows the exact fee before you pay by hand. Fees count towards the daily and lifetime limits.

## Next to Concordium's own wallet

Both wallets can run in the same browser. Each has its own accounts, passcode and storage. Concordium websites then open Concordium's wallet. To use this one, open the menu, select **Accounts** and then **See list** next to **Connected sites**. Turn on **Always use this wallet** and reload the website. Websites can also ask for this wallet by name, as `window.agentOsWallet`.

## Give your agent an ID

1. In the wallet, select the robot icon. Enter a name for the agent, then choose the owner account and the account the agent pays from.
2. Select **Sign the Agent Card**. Agent OS Protocol hosts this small public file.
3. Select **Mint the Agent ID** and wait about half a minute.
4. Select **Let the account pay for this agent**.

On Mainnet the sponsor service of Concordium pays for both transactions. On Testnet the owner account pays about 73 test CCD in total. The name and both addresses are public and stay in the registry. For the next agent select **Agent ID** and **Create another Agent ID**. You can also select **Skip for now** and do this later.

## Connect your agent

1. Select **On this computer** and then **Copy instructions**.
2. Paste them into the AI agent on this computer. It does the rest. It may ask before it runs a command.
3. Open the wallet again and select **Approve connection**.

The agent must be able to run commands on your computer. In Claude Desktop use the Code tab. For a chat in a browser tab or on a phone, use the next section.

Ask the agent for a payment, for example "Pay 1 CCD to MY_OTHER_ADDRESS". The request appears in the wallet and you select **Pay** or **Decline**.

## Connect an agent on the web or a phone

Agents such as Claude or ChatGPT on the web cannot reach your computer. A relay passes their requests on to the wallet. It works on Testnet and Mainnet. Start on Testnet.

1. In the settings of your agent app, add a custom connector with the address `https://relay.agent-os-protocol.com/mcp`.
2. Connect it. A page opens and shows a code.
3. In the wallet, select the robot icon and **In a browser tab or on a phone**. Type the code within five minutes. Never type a code that someone sent you.
4. Set the limits, enter the accounts the agent may pay and select **Approve connection**.

You approve each payment in the wallet, or you let the wallet pay automatically within your limits, to accounts that you name or to any account. Chrome must stay open. The relay sees each request, its amount and recipient, your account and your limits. It cannot change a limit. If someone took over the relay, they could change a request or invent one. So check the recipient before you pay. With automatic payments, it could take up to your limits. If you named accounts, the wallet pays only those. Agent OS Protocol runs it.

## More than one agent

Open the robot icon and select **Add another agent**. Create one more account for it first, because each agent pays from its own account. Up to eight agents can be connected, on this computer and on the web.

Each agent has its own limits, history and Agent ID. The robot icon then opens the list of your agents and shows which one waits for you. Pausing or revoking one leaves the others alone. Two chats in the same app count as one agent and share its limits.

The names keep the agents on this computer apart. They are not a lock: a program on your computer that uses the name of another agent can ask for payments within the limits of that one.

## Let it pay by itself

This is off until you choose it. Select **Change limits** before you approve the connection, or **Edit limits** later. Set **When the agent wants to pay** to **Pay automatically within the limits**, enter the allowed recipients or choose **Any account**, and confirm with your wallet passcode.

The wallet then pays every request that fits, also when its window is closed. The icon shows **AUTO**. Everything else is declined. After a pause or a restart of Chrome, open the wallet and select **Turn on automatic payments**. Nobody checks these payments before they are sent, so keep only what the agent may spend in its account.

## Update

Chrome does not update an unpacked extension. Replace the contents of the same folder and select the reload arrow on the extension card. A restart of Chrome is not enough. If an agent runs on this computer, open that agent in the wallet, select **Setup instructions** and paste them into the agent again. Your accounts, agents and limits stay.

## Stop and remove

**Pause agent** and **Revoke access** in the wallet take effect at once. To remove everything, move your funds out, select **Remove** on the extension card and ask your agent to remove the `agent-os-wallet` MCP server. Then restart the computer and delete `.agent-os-wallet` in your home folder and this folder. Removing the extension deletes the wallet from this browser, so keep the recovery phrase until the accounts are empty.

## What has been tested

This version was tested in Chromium on Linux against a simulated network: accounts, Agent IDs, payments, automatic payments and the relay, and both wallets side by side. It has made no transaction on a public network yet.

The payment code comes from the Concordium Agent Wallet test build 2.12.2.8. That build made real payments on Testnet and Mainnet and minted an Agent ID on both.

Not tested yet: setup on Windows or macOS, token payments on a public network, and agents other than Claude.
