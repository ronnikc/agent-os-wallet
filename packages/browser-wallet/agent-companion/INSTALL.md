# Agent OS Wallet test build

A wallet for you and your AI agents, based on the Concordium Browser Wallet. It is not a Concordium release, it is not in the Chrome Web Store and it has not been audited.

## Install the wallet

1. Put this folder somewhere permanent. Chrome runs the wallet from here.
2. Open `chrome://extensions` and turn on **Developer mode** at the top right.
3. Select **Load unpacked** and choose the `extension` folder. The card must say **Agent OS Wallet**.
4. Open the wallet from the puzzle icon in the toolbar. **Side panel** at the top keeps it open next to the page, as high as your browser window. Create a new wallet with a new recovery phrase. Do not restore your main wallet.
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

## Pay in USDC

The wallet also holds USDC on Base, XDC Network, Solana and NEAR. The accounts come from your recovery phrase, and each agent has its own.

1. On the overview, select one of these networks. The page opens with the Concordium account you have selected. Every account has an address of its own, and the tabs of your agents are next to it. To take a network off the overview, select **Manage Tokens** and then **Hide**.
2. Select **Receive** and copy the address. Send only USDC, and only on that network. On Testnet, [faucet.circle.com](https://faucet.circle.com) gives free test USDC.
3. To let an agent pay, open it with the robot icon, select **Edit limits** and choose USDC under **Add another token**. These limits are separate from the limits in CCD. Then select **Add funds**. It shows what the agent holds and the address to fill on each network.
4. Give the agent the address of an x402 service, for example "Pay for this page with my wallet: ADDRESS". The service pays the network fee.

To send USDC yourself you need a little of the coin of that network for the fee, such as ETH on Base. An agent does not need it. The wallet shows Mainnet or Testnet, never both, and follows the network you chose. Every USDC page says whether the money is real.

## Add other tokens

1. On the overview, select **Manage Tokens** and then the plus.
2. Choose the network. Pick a token from the short list, or enter its address and select **Find token**.
3. If the wallet says that the token is not on its list, compare the address with the website of whoever issues it. Anyone can create a token and give it any name.
4. Select **Add**. The token is now on the overview of this Concordium account. Open it to receive or send it. You need a little of the coin of that network to send.

**Remove** in **Manage Tokens** only takes the token off the overview. It stays in your account, and you can add it again. Agents cannot use these tokens, and they cannot be moved to another network. Some can be [swapped for USDC](#swap).

## Move USDC to another network

This works between Base, XDC Network and Solana, and between their test networks. With real money you can move at most 100 USDC at once for now. Try it on Testnet first.

1. Open USDC on the network you want to move from and select **Move**. You need a little of the coin of that network for the fee. On the other network you need nothing for the move, but a little of its coin to send the USDC on later. The overview shows what you have of each.
2. Choose the network and the amount, at least 1 USDC. It always goes to your own address there.
3. Check what arrives at least and what it costs: 0.5% for the wallet, plus the price of Circle for the delivery and the network fee. Then confirm.

It usually arrives in less than a minute. You can close the wallet meanwhile. If a move to Base or XDC Network is still not there after half an hour, open USDC on that network and select **Deliver it myself**. That needs a little of the coin of that network. Your agents cannot move USDC.

Moves between NEAR and Base or Solana work the same way, with real money only and at most 20 USDC at once for now. Circle does not deliver to or from NEAR, so NEAR Intents does it. It holds your USDC while it is on its way, usually for less than a minute. If it cannot deliver it, it sends it back to the account it came from, less the network costs. If that takes more than half an hour, the wallet shows a link where you can follow it.

## Get coins for network fees

Every network takes its fee in its own coin: ETH on Base, XDC on XDC Network, SOL on Solana and NEAR on NEAR. You can buy a little ETH, SOL or NEAR with USDC that you have on Base, Solana or NEAR.

1. Open USDC on the network you want to pay from and select **Fee coins**. You need a little of the coin of that network to start. So ETH on Base or SOL is enough to get the others.
2. Choose the coin and enter 1 to 5 USDC. One is enough for many payments.
3. The wallet shows the least that arrives, what it is worth, the fee of this wallet (0.5%) and what the exchange and the network take. Confirm it.

NEAR Intents does the exchange, so the same rules as for a move to NEAR apply. XDC cannot be bought this way. Your agents cannot do this.

## Swap

On Base you can swap USDC for cbBTC, which is Bitcoin issued by Coinbase, and on Solana for USDT, and back. On NEAR you can swap USDT for USDC. This works with real money only, and with 1 to 20 USDC at once for now.

1. Open USDC or the token on the overview and select **Swap**. You need a little of the coin of that network for the fee.
2. Enter the amount and select **Continue**. The wallet shows the least that arrives, its price and every fee. The fee of this wallet is 0.5%. On Solana the exchange also costs about 0.15 USDC each time, so swap 5 USDC or more.
3. Confirm. It usually arrives within a minute, and you can close the wallet. The token appears on the overview by itself.

NEAR Intents exchanges it and holds your money while it is on its way. If it cannot deliver, it sends the money back to the same account, less the network costs. Agents cannot swap.

## Let it pay by itself

This is off until you choose it. Select **Change limits** before you approve the connection, or **Edit limits** later. Set **When the agent wants to pay** to **Pay automatically within the limits**, enter the allowed recipients or choose **Any account**, and confirm with your wallet passcode.

The wallet then pays every request that fits, also when its window is closed. The icon shows **AUTO**. Everything else is declined. After a pause or a restart of Chrome, open the wallet and select **Turn on automatic payments**. Nobody checks these payments before they are sent, so keep only what the agent may spend in its account.

## Update

Chrome does not update an unpacked extension. Replace the contents of the same folder and select the reload arrow on the extension card. A restart of Chrome is not enough. If an agent runs on this computer, open that agent in the wallet, select **Setup instructions** and paste them into the agent again. Your accounts, agents and limits stay.

## Stop and remove

**Pause agent** and **Revoke access** in the wallet take effect at once. To remove everything, move your funds out, select **Remove** on the extension card and ask your agent to remove the `agent-os-wallet` MCP server. Then restart the computer and delete `.agent-os-wallet` in your home folder and this folder. Removing the extension deletes the wallet from this browser, so keep the recovery phrase until the accounts are empty.

## What has been tested

On public networks: an agent paid 0.01 real USDC on Base, and 0.01 test USDC several times on Base Sepolia, one of them to a shop on the internet, and twice each on Solana Devnet and NEAR Testnet. The USDC contracts on Base and XDC Network accepted a signature of the wallet in a trial run without sending money. Concordium payments and Agent IDs come from the Concordium Agent Wallet test build, which made real payments and minted Agent IDs on Testnet and Mainnet.

In Chromium on Linux against simulated networks: accounts, Agent IDs, payments on every network, automatic payments, several agents, the relay, and both wallets side by side.

Seven moves of test USDC between Base Sepolia, XDC Apothem and Solana Devnet arrived with the amount the wallet had shown, in every direction.

Two deliveries by the wallet itself, one on Base Sepolia and one on XDC Apothem, arrived as well.

Four moves of real USDC, from Base to XDC Network and Solana and from both back to Base, arrived with exactly the amount that the wallet had shown.

One move of real USDC from Base to NEAR, and one purchase of NEAR for fees with real USDC on Base, arrived with more than the least that the wallet had shown. So did one move of real USDC from NEAR to Base.

Other tokens arrived with the exact amount on every test network: wrapped ETH on Base Sepolia, wrapped XDC on XDC Apothem, PYUSD on Solana Devnet and wrapped NEAR on NEAR Testnet. The code of this wallet sent them, without its screens. The screens were tested on simulated networks.

One swap of 1 real USDC for cbBTC on Base arrived after about half a minute. All other swaps were tested on simulated networks only.

Not tested yet: swapping cbBTC back to USDC and swaps on Solana and NEAR with real money, sending other tokens with real money, buying ETH or SOL for fees with real USDC, moves of real USDC between XDC Network and Solana, payments with real USDC on XDC Network, Solana and NEAR, payments with test USDC on XDC Apothem, agents on Windows, protocol-level tokens on a public network, and agents other than Claude.
