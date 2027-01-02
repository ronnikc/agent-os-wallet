// eslint-disable-next-line import/extensions
import { sha256 } from '@noble/hashes/sha2.js';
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
import type { Token, UsdcAsset, UsdcNetwork } from './network';
import * as onSolana from './solana';
import { checkRules } from './tokens';
import { findHistory, loadHistory, Movement } from './history';
import { isUnderway } from './bridge';
import { exclusive, loadMoves, loadSent, saveSent } from './store';

export { findHistory, loadHistory };
export * from './networks';
export * from './bridge';
export * from './claim';
export { canBuy, intentsLink, isStable, LARGEST_BY_INTENTS, LARGEST_PURCHASE, swapOf } from './intents';
export { addedTo, isAdded, isKnown, knownTokens, readToken, withToken } from './tokens';
export type { AddedToken } from './tokens';
export { unitOf, USDC_DECIMALS } from './network';
export type {
    Movement,
    Account,
    Balance,
    EvmNetwork,
    NearNetwork,
    PreparedTransfer,
    SentTransfer,
    SolanaNetwork,
    Token,
    UsdcAsset,
    UsdcNetwork,
};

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
/** Everything that has to hold before the owner can confirm a transfer of USDC, or of the token in its place. */
export async function prepareTransfer(network: UsdcNetwork, from: string, to: string, amount: bigint) {
    await checkRules(network);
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

const isHere = (network: UsdcNetwork, from: string) => (t: SentTransfer) =>
    t.network === network.id && t.from === from && t.token?.contract === network.token?.contract;
export const loadTransfers = async (network: UsdcNetwork, from: string) =>
    (await loadSent()).filter(isHere(network, from));

/** Sign and send what the owner confirmed. It is recorded first, so a lost answer never leads to a second payment. */
export const sendTransfer = (network: UsdcNetwork, account: Account, prepared: PreparedTransfer) =>
    exclusive(async () => {
        const all = await loadSent();
        const open = (t: SentTransfer) => t.network === network.id && t.from === account.address && t.status === 'sent';
        const moves = await loadMoves();
        if (all.some(open) || moves.some((m) => isUnderway(m, network, account.address)))
            throw new NetworkError('Wait until the last transfer is confirmed.');
        const sent: SentTransfer = {
            ...(await prepared.sign(account)),
            network: network.id,
            ...(network.token ? { token: network.token } : {}),
            from: account.address,
            to: prepared.to,
            amount: prepared.amount.toString(),
            time: Date.now(),
            status: 'sent',
        };
        await saveSent([sent, ...all]);
        // A refusal or a lost answer is cleared up by `followTransfers`, which asks the chain.
        await broadcast(network, sent).catch(() => undefined);
        return sent;
    });
/** Ask the chain about open transfers, and send the same transaction again if it got lost. */
export const followTransfers = (network: UsdcNetwork, from: string) =>
    exclusive(async () => {
        const all = await loadSent();
        const next = await Promise.all(
            all.map(async (t) => {
                if (t.network !== network.id || t.from !== from || t.status !== 'sent') return t;
                return { ...t, status: await follow(network, t) };
            })
        );
        await saveSent(next);
        return next.filter(isHere(network, from));
    });
