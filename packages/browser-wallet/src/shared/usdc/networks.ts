import { mainnet, testnet } from '@shared/constants/networkConfiguration';
import type { EvmNetwork, NearNetwork, SolanaNetwork, UsdcAsset, UsdcNetwork } from './network';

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
/** What an account has for network fees, in four digits and never more than it has. */
export function coinShort({ coinDecimals }: Pick<UsdcNetwork, 'coinDecimals'>, amount: bigint) {
    const unit = 10n ** BigInt(coinDecimals);
    const rest = (amount % unit).toString().padStart(coinDecimals, '0');
    if (amount >= unit) return `${amount / unit}.${rest.slice(0, 2)}`;
    const zeros = rest.search(/[1-9]/);
    if (zeros < 0) return '0.00';
    return zeros < 8
        ? `0.${rest
              .slice(0, zeros + 4)
              .replace(/0+$/, '')
              .padEnd(2, '0')}`
        : '<0.00000001';
}
export const usdcNetworkOf = (id: string) => [...testNetworks, ...realNetworks].find((n) => n.id === id);
