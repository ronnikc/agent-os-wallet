// eslint-disable-next-line import/extensions
import { sha256 } from '@noble/hashes/sha2.js';
import { testnet } from '@shared/constants/networkConfiguration';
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
import * as solana from './solana';

export { USDC_DECIMALS } from './network';
export type {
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
export const nearTestnet: NearNetwork = {
    kind: 'near',
    asset: 'near:USDC',
    id: 'near:testnet',
    name: 'NEAR Testnet',
    coin: 'NEAR',
    coinDecimals: 24,
    rpc: 'https://rpc.testnet.fastnear.com',
    archive: 'https://archival-rpc.testnet.fastnear.com',
    explorer: 'https://testnet.nearblocks.io',
    explorerTx: 'txns',
    contract: '3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af',
};
const testNetworks: UsdcNetwork[] = [baseSepolia, xdcApothem, solanaDevnet, nearTestnet];
const none: UsdcNetwork[] = [];
/** The networks with USDC next to a Concordium network. Mainnet follows after the tests. Always the same list object. */
export const usdcNetworks = (genesisHash?: string) => (genesisHash === testnet.genesisHash ? testNetworks : none);
export const isUsdcAsset = (asset: string): asset is UsdcAsset => testNetworks.some((n) => n.asset === asset);
export const chainLink = (network: UsdcNetwork, kind: 'tx' | 'address', value: string) =>
    `${network.explorer}/${(kind === 'tx' && network.explorerTx) || kind}/${value}${network.explorerSuffix ?? ''}`;

const firstAgent = 'usdcFirstAgentV1';
/** Before there were several agents, the only one used the second account. Its money and its public link stay there. */
export const keepFirstAccounts = (payer: string) => chrome.storage.local.set({ [firstAgent]: payer });
export const firstAgentPayer = async (): Promise<string | undefined> =>
    (await chrome.storage.local.get(firstAgent))[firstAgent];
/**
 * The agent never pays from the account of the owner, which is number 0, and every agent has an account of its own.
 * The number follows from the Concordium account that the agent pays from. So the recovery phrase alone finds all of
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
    return network.kind === 'solana' ? solana.getBalance(network, address) : evm.getBalance(network, address);
}
/** Everything that has to hold before the owner can confirm a transfer of USDC. */
export function prepareTransfer(network: UsdcNetwork, from: string, to: string, amount: bigint) {
    if (network.kind === 'near') return near.prepareTransfer(network, from, to, amount);
    return network.kind === 'solana'
        ? solana.prepareTransfer(network, from, to, amount)
        : evm.prepareTransfer(network, from, to, amount);
}
function broadcast(network: UsdcNetwork, sent: SentTransfer): Promise<unknown> {
    if (network.kind === 'near') return near.broadcast(network, sent);
    return network.kind === 'solana' ? solana.broadcast(network, sent.raw) : evm.broadcast(network, sent.raw);
}
function follow(network: UsdcNetwork, sent: SentTransfer) {
    if (network.kind === 'near') return near.follow(network, sent);
    return network.kind === 'solana' ? solana.follow(network, sent) : evm.follow(network, sent);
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
