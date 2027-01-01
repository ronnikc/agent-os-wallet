// Payments of the agent in USDC on Base and XDC. The wallet signs a permission for one exact amount and one recipient. The
// agent hands it to the shop, and the shop collects it. So whatever is signed counts as spent, until a block that can
// no longer change proves that the permission expired unused.
import { Buffer } from 'buffer/';
import { BaseNetwork, finalBlock, getBalance, isUsdcAsset, isUsed, latestBlock, usdcNetworks } from '@shared/evm/base';
import { Authorization, EvmAccount, parseAddress, signAuthorization, toHex } from '@shared/evm/signing';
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

const sameBase = (a: string, b: string) => a.startsWith('0x') && a.toLowerCase() === b.toLowerCase();

const SHORTEST = 120;
const LONGEST = 900;
// A shop may have a clock that runs behind.
const EARLIER = 600;
const MARGIN = 60;

/** Every check that the wallet makes itself, right before it signs. Returns the network that it may sign for. */
export async function checkUsdc(genesisHash: string, order: LiveOrder, { rules, base }: LiveGrant) {
    const network = networkOf(genesisHash, order.asset);
    if (!network || order.network !== genesisHash) throw new Error('This payment belongs to another network.');
    requireThat(base && order.payer === base, 'This payment belongs to another account.');
    requireThat(order.status === 'pending' && order.expires > Date.now(), 'This request has expired.');
    requireThat(!rules.expires || rules.expires > Date.now(), 'The access you approved has ended.');
    const accepted = (order.offer?.accepted ?? {}) as Record<string, unknown> & { extra?: Record<string, unknown> };
    const { usdc } = network;
    requireThat(
        accepted.scheme === 'exact' &&
            accepted.network === network.id &&
            typeof accepted.asset === 'string' &&
            accepted.asset.toLowerCase() === usdc.contract.toLowerCase() &&
            accepted.extra?.name === usdc.name &&
            accepted.extra?.version === usdc.version,
        'This is not USDC on the right network.'
    );
    requireThat(
        accepted.amount === order.amount && accepted.payTo === order.payTo && /^[1-9]\d*$/.test(order.amount),
        'The request differs from the price of the shop.'
    );
    const caps = Object.entries(rules.assets).find(([asset]) => asset === order.asset)?.[1];
    if (!caps || caps.decimals !== 6 || order.decimals !== 6 || BigInt(order.amount) > BigInt(caps.per))
        throw new Refusal('This payment is above the limit you approved.', 'over_limit');
    let to: string;
    try {
        to = parseAddress(order.payTo);
    } catch {
        throw new Refusal('The address of the recipient has a typing mistake.', 'unknown_recipient');
    }
    requireThat(to !== parseAddress(base), 'The payer and the recipient are the same account.');
    if (to === parseAddress(usdc.contract) || (rules.recipients && !rules.recipients.some((r) => sameBase(r, to))))
        throw new Refusal('You have not allowed this recipient.', 'unknown_recipient');
    const held = await getBalance(network, parseAddress(base));
    if (held.usdc < BigInt(order.amount))
        throw new Refusal('There is not enough USDC in the account of the agent.', 'insufficient_funds');
    return network;
}
/** Sign the payment that was checked. The number of the permission takes the place of a transaction hash. */
export function signUsdc(network: BaseNetwork, order: LiveOrder, account: EvmAccount) {
    requireThat(
        order.offer && sameBase(account.address, order.payer),
        'The account of the agent is not in this wallet.'
    );
    const { resource, accepted, extensions } = order.offer as Offer;
    const now = Math.floor(Date.now() / 1000);
    const time = Math.min(Math.max(Number(accepted.maxTimeoutSeconds) || 0, SHORTEST), LONGEST);
    const authorization: Authorization = {
        from: account.address,
        to: parseAddress(order.payTo),
        value: order.amount,
        validAfter: String(now - EARLIER),
        validBefore: String(now + time),
        nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
    };
    const signature = signAuthorization(network.usdc, authorization, account.privateKey);
    const payload = { x402Version: 2, resource, accepted, payload: { signature, authorization }, extensions };
    return {
        hash: authorization.nonce.slice(2),
        expiry: (now + time) * 1000,
        payment: Buffer.from(JSON.stringify(payload), 'utf8').toString('base64'),
    };
}

/** Whether the shop collected the payment, or undefined while that is still possible. */
export async function readUsdcOutcome(order: LiveOrder): Promise<Outcome | undefined> {
    const network = networkOf(order.network, order.asset);
    if (!network || !order.hash || !order.expiry) return undefined;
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
