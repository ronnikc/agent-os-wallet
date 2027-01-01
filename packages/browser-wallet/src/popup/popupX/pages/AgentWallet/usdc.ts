// Payments of the agent in USDC. The wallet signs a permission for one exact amount and one recipient. The
// agent hands it to the shop, and the shop collects it. So whatever is signed counts as spent, until a block that can
// no longer change proves that the permission expired unused.
import { Buffer } from 'buffer/';
import { Authorization, parseAddress, signAuthorization, toHex } from '@shared/evm/signing';
import {
    isSolanaAddress,
    messageHash,
    messageOf,
    parseSolanaAddress,
    signMessage,
    transferMessage,
} from '@shared/solana/wire';
import { parseNearAddress, readDelegate, signDelegate, transferCall } from '@shared/near/wire';
import { Account, agentIndex, deriveAccount, getBalance, isUsdcAsset, USDC_DECIMALS, usdcNetworks } from '@shared/usdc';
import { finalBlock, isUsed, latestBlock } from '@shared/usdc/evm';
import * as near from '@shared/usdc/near';
import type { EvmNetwork, NearNetwork, SolanaNetwork, UsdcNetwork } from '@shared/usdc';
import { canReceive, newBlockhash, readPayment } from '@shared/usdc/solana';
import type { LiveGrant, LiveOrder, Outcome } from './live';

export const isUsdc = ({ asset }: Pick<LiveOrder, 'asset'>) => isUsdcAsset(asset);
export const paysUsdc = ({ assets }: LiveGrant['rules']) => Object.keys(assets).some(isUsdcAsset);
export const assetName = (asset: string) => (isUsdcAsset(asset) ? 'USDC' : asset);
/** The network of a payment or a limit in USDC. */
export const networkOf = (genesisHash: string, asset: string) =>
    usdcNetworks(genesisHash).find((n) => n.asset === asset);
/** The name of a limit. USDC is one token for each network. */
export const assetTitle = (genesisHash: string, asset: string) => {
    const network = networkOf(genesisHash, asset);
    return network ? `USDC on ${network.name}` : asset;
};

/** The account of the agent for an asset. Base and XDC use one, and Solana and NEAR have their own. */
export function payerOf(grant: Pick<LiveGrant, 'base' | 'sol' | 'near'>, asset: string) {
    if (asset === 'near:USDC') return grant.near;
    return asset === 'sol:USDC' ? grant.sol : grant.base;
}
export type AgentAccounts = { evm: Account; solana: Account; near: Account };
/** The accounts of the agent that pays CCD from `payer`. */
export async function agentAccounts(seed: string, payer: string): Promise<AgentAccounts> {
    const index = await agentIndex(payer);
    return {
        evm: deriveAccount({ kind: 'evm' }, seed, index),
        solana: deriveAccount({ kind: 'solana' }, seed, index),
        near: deriveAccount({ kind: 'near' }, seed, index),
    };
}
/** The accounts that the companion needs to know for these limits. */
export const usedAccounts = ({ assets }: LiveGrant['rules'], { evm, solana, near: onNear }: AgentAccounts) => ({
    ...(['base:USDC', 'xdc:USDC'].some((a) => assets[a]) ? { base: evm.address } : {}),
    ...(assets['sol:USDC'] ? { sol: solana.address } : {}),
    ...(assets['near:USDC'] ? { near: onNear.address } : {}),
});

/** What the shop offered, as it arrived. The wallet reads it again itself. */
export type Offer = { resource: unknown; accepted: Record<string, unknown>; extensions?: unknown };

/** A reason that the agent may see. */
export class Refusal extends Error {
    constructor(message: string, public code: 'over_limit' | 'insufficient_funds' | 'unknown_recipient') {
        super(message);
    }
}
const requireThat = (test: unknown, message: string) => {
    if (!test) throw new Error(message);
};

/** Capital letters have a meaning in addresses of Solana, and not in those of Base and XDC. NEAR has none. */
const sameUsdcAccount = (a: string, b: string) =>
    a === b || (a.startsWith('0x') && a.toLowerCase() === b.toLowerCase());

const SHORTEST = 120;
const LONGEST = 900;
// A shop may have a clock that runs behind.
const EARLIER = 600;
const MARGIN = 60;

/** The signed payment for the shop. `hash` is how the wallet finds it on the chain again. */
type Signed = { hash: string; expiry: number; payment: string };
type Accepted = Record<string, unknown> & { extra?: Record<string, unknown> };
const encode = ({ resource, accepted, extensions }: Offer, payload: object) =>
    Buffer.from(JSON.stringify({ x402Version: 2, resource, accepted, payload, extensions }), 'utf8').toString('base64');

function signEvm(network: EvmNetwork, order: LiveOrder, to: string, account: Account): Signed {
    const offer = order.offer as Offer;
    const now = Math.floor(Date.now() / 1000);
    const time = Math.min(Math.max(Number(offer.accepted.maxTimeoutSeconds) || 0, SHORTEST), LONGEST);
    const authorization: Authorization = {
        from: account.address,
        to,
        value: order.amount,
        validAfter: String(now - EARLIER),
        validBefore: String(now + time),
        nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
    };
    const signature = signAuthorization(network.usdc, authorization, account.privateKey);
    return {
        hash: authorization.nonce.slice(2),
        expiry: (now + time) * 1000,
        payment: encode(offer, { signature, authorization }),
    };
}
// The network refuses a transaction after 150 blocks, which takes about a minute.
const SOLANA_TIME = 90000;
/**
 * How much the network may compute for a payment. Some services accept at most 60,000, and others 400,000. The transfer
 * takes less than 7,000 and a plain note about 360 for each letter. Other letters can take far more.
 */
const unitsFor = (note: string) => (/^[ -~]{0,128}$/.test(note) ? 60000 : 400000);
function signSolana(network: SolanaNetwork, order: LiveOrder, to: string, account: Account, blockhash: string): Signed {
    const offer = order.offer as Offer;
    const { feePayer, memo } = (offer.accepted as Accepted).extra as { feePayer: string; memo?: string };
    // Two payments for the same price have to differ.
    const note = memo ?? toHex(crypto.getRandomValues(new Uint8Array(16))).slice(2);
    const message = transferMessage({
        feePayer,
        from: account.address,
        to,
        mint: network.mint,
        amount: BigInt(order.amount),
        decimals: USDC_DECIMALS,
        blockhash,
        memo: note,
        units: unitsFor(note),
        microLamportsPerUnit: 1n,
    });
    return {
        hash: messageHash(message),
        expiry: Date.now() + SOLANA_TIME,
        payment: encode(offer, { transaction: signMessage(message, account).raw }),
    };
}
// Servers can be a few blocks apart. A service refuses a permission that is valid for longer than it asked for.
const BEHIND = 3;
/**
 * A payment on NEAR ends every earlier one of the same account that the service did not use yet. So they come one at a
 * time. The earlier one is used or has expired after a minute or a few.
 */
export const openBefore = (order: LiveOrder, orders: LiveOrder[]) =>
    order.asset === 'near:USDC'
        ? orders.filter((o) => o.asset === order.asset && o.payer === order.payer && o.status === 'submitted')
        : [];
type NearPlace = { nonce: number; lastBlock: number; expiry: number };
function signNear(network: NearNetwork, order: LiveOrder, to: string, account: Account, place: NearPlace): Signed {
    const { nonce, lastBlock, expiry } = place;
    const call = transferCall(to, BigInt(order.amount), 30n * 10n ** 12n);
    const { hash, raw } = signDelegate(
        { from: account.address, contract: network.contract, call, nonce, lastBlock },
        account
    );
    return { hash, expiry, payment: encode(order.offer as Offer, { signedDelegateAction: raw }) };
}
function placeOnNear({ nonce, block_height: height }: { nonce: number; block_height: number }, accepted: Accepted) {
    const blocks = Math.min(Math.ceil(Number(accepted.maxTimeoutSeconds)) || 0, LONGEST) - BEHIND;
    requireThat(blocks >= 20, 'The service gives too little time for this payment.');
    return {
        // The network takes numbers that only count up. Time does too, so two payments always differ.
        nonce: Math.max(nonce + 1, (height - 1) * 1000000 + (Date.now() % 1000000)),
        lastBlock: height + blocks,
        // A block takes about 0.6 seconds. Only the number of the last block decides in the end.
        expiry: Date.now() + blocks * 600,
    };
}

/** The offer has to be for the official USDC, and the wallet reads nothing else from it. */
function checkOffer(network: UsdcNetwork, { asset, extra = {} }: Accepted, payer: string) {
    if (network.kind === 'evm')
        return (
            typeof asset === 'string' &&
            asset.toLowerCase() === network.usdc.contract.toLowerCase() &&
            extra.name === network.usdc.name &&
            extra.version === network.usdc.version
        );
    if (network.kind === 'near') return asset === network.contract;
    const { feePayer, memo, splits, ataCreationRequired, transactionVersions } = extra;
    return (
        asset === network.mint &&
        // The service pays the network fee, never the account of the agent.
        isSolanaAddress(feePayer) &&
        feePayer !== payer &&
        (memo === undefined || (typeof memo === 'string' && memo && new TextEncoder().encode(memo).length <= 256)) &&
        (splits === undefined || (Array.isArray(splits) && !splits.length)) &&
        !ataCreationRequired &&
        (transactionVersions === undefined || (Array.isArray(transactionVersions) && transactionVersions.includes(0)))
    );
}
function contractOf(network: UsdcNetwork) {
    if (network.kind === 'evm') return network.usdc.contract;
    return network.kind === 'solana' ? network.mint : network.contract;
}
/** Every check that the wallet makes itself, right before it signs. Returns the function that signs this payment. */
export async function checkUsdc(genesisHash: string, order: LiveOrder, grant: LiveGrant) {
    const { rules } = grant;
    const network = networkOf(genesisHash, order.asset);
    if (!network || order.network !== genesisHash) throw new Error('This payment belongs to another network.');
    const payer = payerOf(grant, order.asset);
    if (!payer || order.payer !== payer) throw new Error('This payment belongs to another account.');
    requireThat(order.status === 'pending' && order.expires > Date.now(), 'This request has expired.');
    requireThat(!rules.expires || rules.expires > Date.now(), 'The access you approved has ended.');
    const accepted = (order.offer?.accepted ?? {}) as Accepted;
    requireThat(
        accepted.scheme === 'exact' && accepted.network === network.id && checkOffer(network, accepted, payer),
        'This is not USDC on the right network.'
    );
    requireThat(
        accepted.amount === order.amount && accepted.payTo === order.payTo && /^[1-9]\d*$/.test(order.amount),
        'The request differs from the price of the shop.'
    );
    const caps = Object.entries(rules.assets).find(([asset]) => asset === order.asset)?.[1];
    if (!caps || caps.decimals !== 6 || order.decimals !== 6 || BigInt(order.amount) > BigInt(caps.per))
        throw new Refusal('This payment is above the limit you approved.', 'over_limit');
    const parse = { evm: parseAddress, solana: parseSolanaAddress, near: parseNearAddress }[network.kind];
    const token = contractOf(network);
    let to: string;
    try {
        to = parse(order.payTo);
    } catch {
        throw new Refusal('The address of the recipient has a typing mistake.', 'unknown_recipient');
    }
    requireThat(to !== parse(payer), 'The payer and the recipient are the same account.');
    if (to === parse(token) || (rules.recipients && !rules.recipients.some((r) => sameUsdcAccount(r, to))))
        throw new Refusal('You have not allowed this recipient.', 'unknown_recipient');
    const held = await getBalance(network, parse(payer));
    if (held.usdc < BigInt(order.amount))
        throw new Refusal('There is not enough USDC in the account of the agent.', 'insufficient_funds');
    const own = (account: Account) => {
        requireThat(sameUsdcAccount(account.address, payer), 'The account of the agent is not in this wallet.');
        return account;
    };
    if (network.kind === 'evm') return ({ evm }: AgentAccounts) => signEvm(network, order, to, own(evm));
    if (network.kind === 'near') {
        if (!(await near.canReceive(network, to)))
            throw new Refusal('The recipient has no USDC account on NEAR.', 'unknown_recipient');
        const key = await near.readKey(network, payer);
        if (!key)
            throw new Refusal(
                'The NEAR account of the agent is not open yet. Send a little NEAR to it once.',
                'insufficient_funds'
            );
        const place = placeOnNear(key, accepted);
        return (accounts: AgentAccounts) => signNear(network, order, to, own(accounts.near), place);
    }
    if (!(await canReceive(network, to)))
        throw new Refusal('The recipient has no USDC account on Solana.', 'unknown_recipient');
    const { blockhash } = await newBlockhash(network);
    return ({ solana }: AgentAccounts) => signSolana(network, order, to, own(solana), blockhash);
}

// The background asks every second, and public servers of Solana and NEAR limit how often.
const PAUSE = 4000;
const asked = new Map<string, number>();
const isEarly = (id: string) => {
    if (Date.now() - (asked.get(id) ?? 0) < PAUSE) return true;
    asked.set(id, Date.now());
    return false;
};
const outcomeOf = (found: near.Payment): Outcome | undefined => {
    if (!found) return undefined;
    if (found === 'absent') return { outcome: 'not_included', block: null };
    return { outcome: found.ok ? 'finalized' : 'rejected', block: found.block };
};
async function readNearOutcome(network: NearNetwork, { id, hash, payment, payer }: LiveOrder) {
    if (!payment || isEarly(id)) return undefined;
    const { payload } = JSON.parse(Buffer.from(payment, 'base64').toString('utf8'));
    const signed = readDelegate(payload.signedDelegateAction);
    requireThat(signed.hash === hash, 'This is not the payment that was signed.');
    return outcomeOf(await near.readPayment(network, payer, signed.nonce, signed.lastBlock));
}
async function readSolanaOutcome(network: SolanaNetwork, order: LiveOrder): Promise<Outcome | undefined> {
    const { id, hash, expiry, payment, payer } = order;
    if (!payment || !hash || !expiry || isEarly(id)) return undefined;
    const { payload } = JSON.parse(Buffer.from(payment, 'base64').toString('utf8'));
    const message = messageOf(payload.transaction);
    requireThat(messageHash(message) === hash, 'This is not the payment that was signed.');
    return outcomeOf(await readPayment(network, payer, message, expiry - SOLANA_TIME, expiry + MARGIN * 1000));
}
/** Whether the shop collected the payment, or undefined while that is still possible. */
export async function readUsdcOutcome(order: LiveOrder): Promise<Outcome | undefined> {
    const network = networkOf(order.network, order.asset);
    if (!network || !order.hash || !order.expiry) return undefined;
    if (network.kind === 'solana') return readSolanaOutcome(network, order);
    if (network.kind === 'near') return readNearOutcome(network, order);
    const nonce = `0x${order.hash}`;
    const latest = await latestBlock(network);
    if (await isUsed(network, order.payer, nonce, latest.tag))
        return { outcome: 'finalized', block: latest.hash.slice(2) };
    const final = await finalBlock(network);
    if (final.time * 1000 <= order.expiry + MARGIN * 1000) return undefined;
    // The contract refuses an expired permission, so after this block it can never be used.
    return (await isUsed(network, order.payer, nonce, final.tag))
        ? undefined
        : { outcome: 'not_included', block: null };
}
