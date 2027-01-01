import { walletApi } from '@wallet-api';

const previous = window.agentOsWallet;
window.agentOsWallet = walletApi;
window.dispatchEvent(new Event('agentOsWallet#initialized'));

// Concordium websites look for window.concordium. If Concordium's own wallet is installed too, it keeps that name,
// unless the user prefers this wallet. See takeOverConcordium in the background script.
if (!window.concordium || window.concordium === previous) {
    window.concordium = walletApi;
    window.dispatchEvent(new Event('concordium#initialized'));
}
