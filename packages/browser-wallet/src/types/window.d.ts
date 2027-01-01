import type { WalletApi } from '@concordium/browser-wallet-api-helpers';

declare global {
    interface Window {
        agentOsWallet: WalletApi | undefined;
    }
}
