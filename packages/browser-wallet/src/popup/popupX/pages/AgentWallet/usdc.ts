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
import { Account, agentIndex, deriveAccount, getBalance, isUsdcAsset, USDC_DECIMALS, usdcNetworks } from '@shared/usdc';
import { finalBlock, isUsed, latestBlock } from '@shared/usdc/evm';
import type { EvmNetwork, SolanaNetwork } from '@shared/usdc';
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

/** The account of the agent for an asset. Base and XDC use one, and Solana uses another. */
export const payerOf = (grant: Pick<LiveGrant, 'base' | 'sol'>, asset: string) =>
    asset === 'sol:USDC' ? grant.sol : grant.base;
export type AgentAccounts = { evm: Account; solana: Account };
/** The accounts of the agent that pays CCD from `payer`. */
export async function agentAccounts(seed: string, payer: string): Promise<AgentAccounts> {
    const index = await agentIndex(payer);
    return {
        evm: deriveAccount({ kind: 'evm' }, seed, index),
        solana: deriveAccount({ kind: 'solana' }, seed, index),
    };
}
/** The accounts that the companion needs to know for these limits. */
export const usedAccounts = ({ assets }: LiveGrant['rules'], { evm, solana }: AgentAccounts) => ({
    ...(['base:USDC', 'xdc:USDC'].some((a) => assets[a]) ? { base: evm.address } : {}),
    ...(assets['sol:USDC'] ? { sol: solana.address } : {}),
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

/** Capital letters have a meaning in addresses of Solana, and not in those of Base and XDC. */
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
function signSolana(network: SolanaNetwork, order: LiveOrder, to: string, account: Account, blockhash: string): Signed {
    const offer = order.offer as Offer;
    const { feePayer, memo } = (offer.accepted as Accepted).extra as { feePayer: string; memo?: string };
    const message = transferMessage({
        feePayer,
        from: account.address,
        to,
        mint: network.mint,
        amount: BigInt(order.amount),
        decimals: USDC_DECIMALS,
        blockhash,
        // Two payments for the same price have to differ.
        memo: memo ?? toHex(crypto.getRandomValues(new Uint8Array(16))).slice(2),
        // The most that services accept. A long note of a shop needs a lot, and unused units cost the service almost nothing.
        units: 400000,
        microLamportsPerUnit: 1n,
    });
    return {
        hash: messageHash(message),
        expiry: Date.now() + SOLANA_TIME,
        payment: encode(offer, { transaction: signMessage(message, account).raw }),
    };
}

/** The offer has to be for the official USDC, and the wallet reads nothing else from it. */
function checkOffer(network: EvmNetwork | SolanaNetwork, { asset, extra = {} }: Accepted, payer: string) {
    if (network.kind === 'evm')
        return (
            typeof asset === 'string' &&
            asset.toLowerCase() === network.usdc.contract.toLowerCase() &&
            extra.name === network.usdc.name &&
            extra.version === network.usdc.version
        );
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
    const parse = network.kind === 'evm' ? parseAddress : parseSolanaAddress;
    const token = network.kind === 'evm' ? network.usdc.contract : network.mint;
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
    if (!(await canReceive(network, to)))
        throw new Refusal('The recipient has no USDC account on Solana.', 'unknown_recipient');
    const { blockhash } = await newBlockhash(network);
    return ({ solana }: AgentAccounts) => signSolana(network, order, to, own(solana), blockhash);
}

// The background asks every second, and public servers of Solana limit how often.
const SOLANA_PAUSE = 4000;
const asked = new Map<string, number>();
async function readSolanaOutcome(network: SolanaNetwork, order: LiveOrder): Promise<Outcome | undefined> {
    const { id, hash, expiry, payment, payer } = order;
    if (!payment || !hash || !expiry || Date.now() - (asked.get(id) ?? 0) < SOLANA_PAUSE) return undefined;
    asked.set(id, Date.now());
    const { payload } = JSON.parse(Buffer.from(payment, 'base64').toString('utf8'));
    const message = messageOf(payload.transaction);
    requireThat(messageHash(message) === hash, 'This is not the payment that was signed.');
    const found = await readPayment(network, payer, message, expiry - SOLANA_TIME, expiry + MARGIN * 1000);
    if (!found) return undefined;
    if (found === 'absent') return { outcome: 'not_included', block: null };
    return { outcome: found.ok ? 'finalized' : 'rejected', block: found.block };
}
/** Whether the shop collected the payment, or undefined while that is still possible. */
export async function readUsdcOutcome(order: LiveOrder): Promise<Outcome | undefined> {
    const network = networkOf(order.network, order.asset);
    if (!network || !order.hash || !order.expiry) return undefined;
    if (network.kind === 'solana') return readSolanaOutcome(network, order);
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
