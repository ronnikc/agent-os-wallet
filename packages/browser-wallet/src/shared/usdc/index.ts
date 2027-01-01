// eslint-disable-next-line import/extensions
import { sha256 } from '@noble/hashes/sha2.js';
import { mainnet, testnet } from '@shared/constants/networkConfiguration';
import { deriveEvmAccount } from '@shared/evm/signing';
import { deriveSolanaAccount } from '@shared/solana/wire';
import { deriveNearAccount } from '@shared/near/wire';
import * as evm from './evm';
import * as near from './near';
import {
    Account,
    Balance,
    EvmNetwork,
    NearNetwork,
    NetworkError,
    PreparedTransfer,
    SentTransfer,
    SolanaNetwork,
} from './network';
import type { UsdcAsset, UsdcNetwork } from './network';
import * as onSolana from './solana';
import { findHistory, loadHistory, Movement } from './history';

export { findHistory, loadHistory };
export { USDC_DECIMALS } from './network';
export type {
    Movement,
    Account,
    Balance,
    EvmNetwork,
    NearNetwork,
    PreparedTransfer,
    SentTransfer,
    SolanaNetwork,
    UsdcAsset,
    UsdcNetwork,
};

// https://developers.circle.com/stablecoins/usdc-contract-addresses
export const baseSepolia: EvmNetwork = {
    kind: 'evm',
    asset: 'base:USDC',
    id: 'eip155:84532',
    name: 'Base Sepolia',
    chainId: 84532,
    coin: 'ETH',
    coinDecimals: 18,
    test: true,
    layerTwo: true,
    rpc: 'https://sepolia.base.org',
    // A block every 0.2 seconds, so this is about two days.
    logs: { url: 'https://base-sepolia-rpc.publicnode.com', range: 49000, pages: 18 },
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
    test: true,
    layerTwo: false,
    rpc: 'https://rpc.apothem.network',
    logs: { url: 'https://rpc.apothem.network', range: 49000, pages: 4 },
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
    test: true,
    rpc: 'https://api.devnet.solana.com',
    explorer: 'https://explorer.solana.com',
    explorerSuffix: '?cluster=devnet',
    mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
};
export const nearTestnet: NearNetwork = {
    kind: 'near',
    asset: 'near:USDC',
    id: 'near:testnet',
    name: 'NEAR Testnet',
    coin: 'NEAR',
    coinDecimals: 24,
    test: true,
    rpc: 'https://rpc.testnet.fastnear.com',
    archive: 'https://archival-rpc.testnet.fastnear.com',
    explorer: 'https://testnet.nearblocks.io',
    explorerTx: 'txns',
    contract: '3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af',
};
export const base: EvmNetwork = {
    ...baseSepolia,
    id: 'eip155:8453',
    name: 'Base',
    chainId: 8453,
    test: false,
    rpc: 'https://mainnet.base.org',
    backup: 'https://base-rpc.publicnode.com',
    // A block every 0.2 seconds, so this is about two days.
    logs: { url: 'https://base-rpc.publicnode.com', range: 49000, pages: 18 },
    explorer: 'https://basescan.org',
    // This contract signs with another name than the one on the test network.
    usdc: { name: 'USD Coin', version: '2', chainId: 8453, contract: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
};
export const xdc: EvmNetwork = {
    ...xdcApothem,
    id: 'eip155:50',
    name: 'XDC Network',
    chainId: 50,
    test: false,
    rpc: 'https://xdc.drpc.org',
    backup: 'https://rpc.ankr.com/xdc',
    logs: { url: 'https://rpc.xinfin.network', range: 49000, pages: 7 },
    explorer: 'https://xdcscan.com',
    usdc: { name: 'USDC', version: '2', chainId: 50, contract: '0xfA2958CB79b0491CC627c1557F441eF849Ca8eb1' },
};
export const solana: SolanaNetwork = {
    kind: 'solana',
    asset: 'sol:USDC',
    id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    name: 'Solana',
    coin: 'SOL',
    coinDecimals: 9,
    test: false,
    rpc: 'https://solana-rpc.publicnode.com',
    explorer: 'https://explorer.solana.com',
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
};
export const nearMainnet: NearNetwork = {
    ...nearTestnet,
    id: 'near:mainnet',
    name: 'NEAR',
    test: false,
    rpc: 'https://rpc.mainnet.fastnear.com',
    archive: 'https://archival-rpc.mainnet.fastnear.com',
    transfers: 'https://transfers.main.fastnear.com/v0/transfers',
    explorer: 'https://nearblocks.io',
    contract: '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1',
};
const testNetworks: UsdcNetwork[] = [baseSepolia, xdcApothem, solanaDevnet, nearTestnet];
const realNetworks: UsdcNetwork[] = [base, xdc, solana, nearMainnet];
const none: UsdcNetwork[] = [];
/** The networks with USDC next to a Concordium network. Always the same list object. */
export const usdcNetworks = (genesisHash?: string) => {
    if (genesisHash === mainnet.genesisHash) return realNetworks;
    return genesisHash === testnet.genesisHash ? testNetworks : none;
};
export const isUsdcAsset = (asset: string): asset is UsdcAsset => testNetworks.some((n) => n.asset === asset);
export const chainLink = (network: UsdcNetwork, kind: 'tx' | 'address', value: string) =>
    `${network.explorer}/${(kind === 'tx' && network.explorerTx) || kind}/${value}${network.explorerSuffix ?? ''}`;

const firstAgent = 'usdcFirstAgentV1';
/** Before there were several agents, the only one used the second account. Its money and its public link stay there. */
export const keepFirstAccounts = (payer: string) => chrome.storage.local.set({ [firstAgent]: payer });
export const firstAgentPayer = async (): Promise<string | undefined> =>
    (await chrome.storage.local.get(firstAgent))[firstAgent];
/**
 * Every Concordium account has USDC accounts of its own. An agent pays from those of its Concordium account, and never
 * from number 0, which belongs to the owner. The number follows from the address of the Concordium account. So the recovery phrase alone finds all of
 * them again, whatever this browser still knows.
 */
export async function agentIndex(payer: string) {
    if ((await firstAgentPayer()) === payer) return 1;
    const [a, b, c, d] = sha256(new TextEncoder().encode(`agent-os-wallet:usdc:${payer}`));
    // Numbers below 2^31, above those that wallets count up to.
    return 1000000 + (a % 127) * 2 ** 24 + b * 2 ** 16 + c * 2 ** 8 + d;
}
/** The accounts of this wallet. Base and XDC use the same addresses. */
const derive = { evm: deriveEvmAccount, solana: deriveSolanaAccount, near: deriveNearAccount };
export const deriveAccount = ({ kind }: Pick<UsdcNetwork, 'kind'>, seed: string, index = 0): Account =>
    derive[kind](seed, index);

export function getBalance(network: UsdcNetwork, address: string): Promise<Balance> {
    if (network.kind === 'near') return near.getBalance(network, address);
    return network.kind === 'solana' ? onSolana.getBalance(network, address) : evm.getBalance(network, address);
}
/** Everything that has to hold before the owner can confirm a transfer of USDC. */
export function prepareTransfer(network: UsdcNetwork, from: string, to: string, amount: bigint) {
    if (network.kind === 'near') return near.prepareTransfer(network, from, to, amount);
    return network.kind === 'solana'
        ? onSolana.prepareTransfer(network, from, to, amount)
        : evm.prepareTransfer(network, from, to, amount);
}
function broadcast(network: UsdcNetwork, sent: SentTransfer): Promise<unknown> {
    if (network.kind === 'near') return near.broadcast(network, sent);
    return network.kind === 'solana' ? onSolana.broadcast(network, sent.raw) : evm.broadcast(network, sent.raw);
}
function follow(network: UsdcNetwork, sent: SentTransfer) {
    if (network.kind === 'near') return near.follow(network, sent);
    return network.kind === 'solana' ? onSolana.follow(network, sent) : evm.follow(network, sent);
}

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
        await broadcast(network, sent).catch(() => undefined);
        return sent;
    });
/** Ask the chain about open transfers, and send the same transaction again if it got lost. */
export const followTransfers = (network: UsdcNetwork, from: string) =>
    exclusive(async () => {
        const all = await load();
        const next = await Promise.all(
            all.map(async (t) => {
                if (t.network !== network.id || t.from !== from || t.status !== 'sent') return t;
                return { ...t, status: await follow(network, t) };
            })
        );
        await save(next);
        return next.filter((t) => t.network === network.id && t.from === from);
    });
