import { testnet } from '@shared/constants/networkConfiguration';
import { deriveEvmAccount } from '@shared/evm/signing';
import { deriveSolanaAccount } from '@shared/solana/wire';
import * as evm from './evm';
import { Account, Balance, EvmNetwork, NetworkError, PreparedTransfer, SentTransfer, SolanaNetwork } from './network';
import type { UsdcAsset, UsdcNetwork } from './network';
import * as solana from './solana';

export { USDC_DECIMALS } from './network';
export type { Account, Balance, EvmNetwork, PreparedTransfer, SentTransfer, SolanaNetwork, UsdcAsset, UsdcNetwork };

// https://developers.circle.com/stablecoins/usdc-contract-addresses
export const baseSepolia: EvmNetwork = {
    kind: 'evm',
    asset: 'base:USDC',
    id: 'eip155:84532',
    name: 'Base Sepolia',
    chainId: 84532,
    coin: 'ETH',
    coinDecimals: 18,
    layerTwo: true,
    rpc: 'https://sepolia.base.org',
    explorer: 'https://sepolia.basescan.org',
    usdc: { name: 'USDC', version: '2', chainId: 84532, contract: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' },
};
export const xdcApothem: EvmNetwork = {
    kind: 'evm',
    asset: 'xdc:USDC',
    id: 'eip155:51',
    name: 'XDC Apothem',
    chainId: 51,
    coin: 'XDC',
    coinDecimals: 18,
    layerTwo: false,
    rpc: 'https://rpc.apothem.network',
    explorer: 'https://testnet.xdcscan.com',
    usdc: { name: 'USDC', version: '2', chainId: 51, contract: '0xb5AB69F7bBada22B28e79C8FFAECe55eF1c771D4' },
};
export const solanaDevnet: SolanaNetwork = {
    kind: 'solana',
    asset: 'sol:USDC',
    id: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
    name: 'Solana Devnet',
    coin: 'SOL',
    coinDecimals: 9,
    rpc: 'https://api.devnet.solana.com',
    explorer: 'https://explorer.solana.com',
    explorerSuffix: '?cluster=devnet',
    mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
};
const testNetworks: UsdcNetwork[] = [baseSepolia, xdcApothem, solanaDevnet];
const none: UsdcNetwork[] = [];
/** The networks with USDC next to a Concordium network. Mainnet follows after the tests. Always the same list object. */
export const usdcNetworks = (genesisHash?: string) => (genesisHash === testnet.genesisHash ? testNetworks : none);
export const isUsdcAsset = (asset: string): asset is UsdcAsset => testNetworks.some((n) => n.asset === asset);
export const chainLink = (network: UsdcNetwork, kind: 'tx' | 'address', value: string) =>
    `${network.explorer}/${kind}/${value}${network.explorerSuffix ?? ''}`;

/** The agent never pays from the account of the owner. */
const accountIndex = { owner: 0, agent: 1 } as const;
export type Role = keyof typeof accountIndex;
/** The accounts of this wallet. Base and XDC use the same addresses. */
export const deriveAccount = ({ kind }: Pick<UsdcNetwork, 'kind'>, seed: string, role: Role): Account =>
    (kind === 'solana' ? deriveSolanaAccount : deriveEvmAccount)(seed, accountIndex[role]);

export const getBalance = (network: UsdcNetwork, address: string): Promise<Balance> =>
    network.kind === 'solana' ? solana.getBalance(network, address) : evm.getBalance(network, address);
/** Everything that has to hold before the owner can confirm a transfer of USDC. */
export const prepareTransfer = (network: UsdcNetwork, from: string, to: string, amount: bigint) =>
    network.kind === 'solana'
        ? solana.prepareTransfer(network, from, to, amount)
        : evm.prepareTransfer(network, from, to, amount);

const storage = 'baseTransfersV1';
const load = async (): Promise<SentTransfer[]> => (await chrome.storage.local.get(storage))[storage] ?? [];
const save = (all: SentTransfer[]) => chrome.storage.local.set({ [storage]: all.slice(0, 200) });
export const loadTransfers = async (network: UsdcNetwork, from: string) =>
    (await load()).filter((t) => t.network === network.id && t.from === from);
const exclusive = <T>(task: () => Promise<T>): Promise<T> => navigator.locks.request('base-transfer', task);

/** Sign and send what the owner confirmed. It is recorded first, so a lost answer never leads to a second payment. */
export const sendTransfer = (network: UsdcNetwork, account: Account, prepared: PreparedTransfer) =>
    exclusive(async () => {
        const all = await load();
        const open = (t: SentTransfer) => t.network === network.id && t.from === account.address && t.status === 'sent';
        if (all.some(open)) throw new NetworkError('Wait until the last transfer is confirmed.');
        const sent: SentTransfer = {
            ...(await prepared.sign(account)),
            network: network.id,
            from: account.address,
            to: prepared.to,
            amount: prepared.amount.toString(),
            time: Date.now(),
            status: 'sent',
        };
        await save([sent, ...all]);
        // A refusal or a lost answer is cleared up by `followTransfers`, which asks the chain.
        await (network.kind === 'solana'
            ? solana.broadcast(network, sent.raw)
            : evm.broadcast(network, sent.raw)
        ).catch(() => undefined);
        return sent;
    });
/** Ask the chain about open transfers, and send the same transaction again if it got lost. */
export const followTransfers = (network: UsdcNetwork, from: string) =>
    exclusive(async () => {
        const all = await load();
        const next = await Promise.all(
            all.map(async (t) => {
                if (t.network !== network.id || t.from !== from || t.status !== 'sent') return t;
                const status = await (network.kind === 'solana' ? solana.follow(network, t) : evm.follow(network, t));
                return { ...t, status };
            })
        );
        await save(next);
        return next.filter((t) => t.network === network.id && t.from === from);
    });
