/* eslint-disable import/extensions */
import { Buffer } from 'buffer/';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { encodeCall, parseAddress, signTransaction } from '@shared/evm/signing';
import { isKeyAccount } from '@shared/near/wire';
import { fromBase58, isKeyAddress, isSolanaAddress, signMessage, toBase58, transferMessage } from '@shared/solana/wire';
import * as evm from './evm';
import { serviceKey, treasuryOnNear } from './intentsConfig';
import * as near from './near';
import { Account, Balance, NetworkError, rpc, SentTransfer, Signed, unitOf, UsdcNetwork } from './network';
import { usdcNetworkOf } from './networks';
import * as onSolana from './solana';
import { knownTokens, sameToken, withToken } from './tokens';

/**
 * Circle's own service does not reach NEAR. NEAR Intents does: the USDC goes to an address that is made for this one
 * move, and the service pays out on the other network, or sends it back. So unlike with Circle, the owner trusts this
 * service for the minute that it takes. https://docs.near-intents.org
 */
const api = 'https://1click.chaindefuser.com/v0';
/** Circle's USDC on each network, as the service calls it. There is no test network. */
const assets: Record<string, string | undefined> = {
    'eip155:8453': 'nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near',
    'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near',
    'near:mainnet': 'nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1',
};
/** The coins for network fees. They arrive as themselves, not wrapped. */
const coins: Record<string, string | undefined> = {
    'eip155:8453': 'nep141:base.omft.near',
    'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'nep141:sol.omft.near',
    'near:mainnet': 'nep141:wrap.near',
};
/** The token that USDC can be swapped for on each network, and back. Not every token the service lists has a price. */
type Swap = { asset: string; symbol: string; stable?: boolean; onlyBack?: boolean };
const swaps: Record<string, Swap | undefined> = {
    'eip155:8453': { asset: 'nep141:base-0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf.omft.near', symbol: 'cbBTC' },
    'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': {
        asset: 'nep141:sol-c800a4bd850783ccb82c2b2c7e84175443606352.omft.near',
        symbol: 'USDT',
        stable: true,
    },
    // Nobody sells USDT here for less than about 200 USDC.
    'near:mainnet': { asset: 'nep141:usdt.tether-token.near', symbol: 'USDT', stable: true, onlyBack: true },
};
/** The most that can move at once, in whole USDC, and the most that can buy coins. */
export const LARGEST_BY_INTENTS = 20n;
export const LARGEST_PURCHASE = 5n;
/** Moves from NEAR open with the address that receives the fee of this wallet. */
const leavesFrom = ({ id, kind }: UsdcNetwork) => !!assets[id] && (kind !== 'near' || !!treasuryOnNear);
export const viaIntents = (from: UsdcNetwork, to: UsdcNetwork) =>
    (from.kind === 'near') !== (to.kind === 'near') && leavesFrom(from) && !!assets[to.id];

/** Whether USDC on one network can buy the coin for fees of a network, also of the same one. */
export const canBuy = (from: UsdcNetwork, to: UsdcNetwork) => leavesFrom(from) && !!coins[to.id];

const swapToken = (network: UsdcNetwork) =>
    knownTokens(network).find(({ symbol }) => symbol === swaps[network.id]?.symbol);
/** The other side of a swap: the network with the token for USDC, and with USDC for the token. */
export function swapOf(network: UsdcNetwork): UsdcNetwork | undefined {
    const token = swapToken(network);
    if (!token || !leavesFrom(network)) return undefined;
    if (!network.token) return swaps[network.id]?.onlyBack ? undefined : withToken(network, token);
    return sameToken(network.token, token) ? usdcNetworkOf(network.id) : undefined;
}
/** Whether what this view of a network holds is worth a dollar each: USDC itself, or USDT. */
export const isStable = ({ id, token }: UsdcNetwork) => !token || !!swaps[id]?.stable;
export const isSwap = ({ source, target }: Pick<Order, 'source' | 'target'>) => !!(source.token || target.token);

export type Order = {
    /** If a network has a token in the place of USDC, that token is swapped. */
    source: UsdcNetwork;
    target: UsdcNetwork;
    from: string;
    to: string;
    /** What the service gets, and what this wallet gets. */
    amount: bigint;
    fee: bigint;
    treasury: string;
    /** What arrives is the coin for fees, not USDC. */
    buys?: boolean;
};
const ask = (path: string, body?: object, patience = 20000) =>
    fetch(`${api}${path}`, {
        ...(body
            ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
            : {}),
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal: AbortSignal.timeout(patience),
    });

// Hundredths of a percent. The owner sees what arrives with the first one. The second one is stricter, so that a small
// change of the price between the two questions does not stop the move. Coins change their price faster than USDC.
const tolerance = { shown: 50, signed: 30 };
const coinTolerance = { shown: 200, signed: 100 };
// Everything else in an answer is ignored, and then the signature does not fit. Otherwise somebody could take a genuine
// offer for their own address and write that address into the answer, so that it looks like the one that was asked for.
const termsOfOffer = ['amountIn', 'amountInFormatted', 'amountInUsd', 'minAmountIn', 'amountOut'].concat(
    ['amountOutFormatted', 'amountOutUsd', 'minAmountOut', 'timeEstimate', 'refundFee', 'withdrawFee'],
    ['depositAddress', 'depositMemo', 'deadline', 'timeWhenInactive']
);
// If the service cannot pay out within this time, it sends the USDC back.
const REFUND_AFTER = 60 * 60000;
// The service watches the address for three days.
const LEAST_WATCH = 24 * 3600000;
/** A purchase or a swap that gives less than this part of its value is refused. */
const LEAST_WORTH = 0.9;
type Quote = Record<string, string | number | undefined>;
/** An offer. The signature covers what was asked, so nobody on the way can change the address or the recipient. */
async function askPrice(order: Order, dry: boolean) {
    const { source, target, from, to, amount, buys } = order;
    const swapped = isSwap(order);
    const steady = !buys && isStable(source) && isStable(target);
    const slippage = steady ? tolerance : coinTolerance;
    const assetOn = ({ id, token }: UsdcNetwork) => (token ? swaps[id]?.asset : assets[id]);
    const request = {
        dry,
        swapType: 'EXACT_INPUT',
        slippageTolerance: dry ? slippage.shown : slippage.signed,
        originAsset: assetOn(source),
        depositType: 'ORIGIN_CHAIN',
        destinationAsset: buys ? coins[target.id] : assetOn(target),
        amount: amount.toString(),
        refundTo: from,
        refundType: 'ORIGIN_CHAIN',
        recipient: to,
        recipientType: 'DESTINATION_CHAIN',
        deadline: new Date(Date.now() + REFUND_AFTER).toISOString(),
    };
    const reply = await ask('/quote', request)
        .then((r) => (r.ok ? r.json() : undefined))
        .catch(() => undefined);
    const { quote: terms, signature, timestamp } = (reply ?? {}) as Record<string, unknown>;
    const none = new NetworkError('NEAR Intents gave no price for this. Try again in a moment.');
    if (!terms || typeof terms !== 'object' || typeof signature !== 'string' || typeof timestamp !== 'string')
        throw none;
    const quote = Object.fromEntries(Object.entries(terms).filter(([name]) => termsOfOffer.includes(name))) as Quote;
    // An offer without an address is signed without the details that come with one.
    const signedLater = ['timeEstimate', 'refundFee', 'withdrawFee', 'deadline', 'timeWhenInactive'];
    const offer = Object.entries(quote).filter(([name, value]) => value && !(dry && signedLater.includes(name)));
    const signed: Quote = { ...(request as unknown as Quote), ...Object.fromEntries(offer), timestamp };
    const text = JSON.stringify(signed, Object.keys(signed).sort());
    let genuine = false;
    try {
        genuine = ed25519.verify(
            fromBase58(signature.replace(/^ed25519:/, ''), 64),
            new Uint8Array(Buffer.from(toBase58(sha256(new Uint8Array(Buffer.from(text, 'utf8')))), 'utf8')),
            fromBase58(serviceKey)
        );
    } catch {
        // What cannot be read is not genuine.
    }
    if (!genuine) throw new NetworkError('The answer of NEAR Intents is not genuine. Nothing was sent.');
    const least = String(quote.minAmountOut);
    if (!/^[0-9]{1,30}$/.test(least) || quote.amountIn !== request.amount) throw none;
    // The help of the service asks for this if something goes wrong.
    const proof = JSON.stringify({ request, quote, signature, timestamp });
    if (!buys && !swapped) {
        if (BigInt(least) > amount) throw none;
        return { least: BigInt(least), worth: BigInt(least), value: amount, quote, proof };
    }
    // What leaves, and the least that arrives, in millionths of a dollar like USDC. For USDC and USDT the word of the
    // service does not count.
    const value = isStable(source) ? Number(amount) : Math.floor(Number(quote.amountInUsd) * 1e6);
    const worth =
        !buys && isStable(target)
            ? Number(least)
            : Math.floor((Number(quote.amountOutUsd) * 1e6 * Number(least)) / Number(quote.amountOut));
    if (!(value > 0 && worth > 0 && worth < value * 1.1) || least === '0') throw none;
    if (worth < value * LEAST_WORTH)
        throw new NetworkError(
            swapped
                ? 'The exchange costs more than a tenth of this. Use a larger amount, or try again later.'
                : 'The price is bad at the moment. Nothing was sent. Try again later.'
        );
    return { least: BigInt(least), worth: BigInt(worth), value: BigInt(value), quote, proof };
}
const isAddressOn = ({ kind }: UsdcNetwork, address: unknown): address is string => {
    if (kind === 'near') return isKeyAccount(address);
    if (kind === 'solana') return isSolanaAddress(address) && isKeyAddress(address as string);
    try {
        return parseAddress(address as string) === address && !/^0x0{40}$/.test(address);
    } catch {
        return false;
    }
};
/** The address for this one move. */
async function askDeposit(order: Order, least: bigint) {
    const offer = await askPrice(order, false);
    if (offer.least < least)
        throw new NetworkError('The price of the delivery went up. Go back and check the new amounts.');
    const { depositAddress, depositMemo, deadline } = offer.quote;
    if (
        !isAddressOn(order.source, depositAddress) ||
        depositAddress === order.from ||
        depositMemo ||
        !(Date.parse(String(deadline)) > Date.now() + LEAST_WATCH)
    )
        throw new NetworkError('NEAR Intents gave an answer that this wallet cannot use. Nothing was sent.');
    return { deposit: depositAddress, proof: offer.proof };
}

type Later = Signed & { status: SentTransfer['status'] };
type Side = {
    coinFee: bigint;
    sign: (account: Account, deposit: string) => Promise<Signed & { later?: Later; cancel?: string }>;
};
const gasForTransfer = 90000n;
const limits = { units: 100000, microLamportsPerUnit: 50000n };
/** How to pay the service and this wallet on the first network. */
async function sideOf({ source, from, amount, fee, treasury }: Order): Promise<Side> {
    if (source.kind === 'near') {
        if (!treasury || (fee && !(await near.canReceive(source, treasury))))
            throw new NetworkError(`Moves from ${source.name} are not open yet.`);
        const { cost, sign } = await near.prepareDeposit(source, from);
        return {
            coinFee: cost,
            sign: (account, deposit) => sign(account, { to: deposit, amount }, { to: treasury, amount: fee }),
        };
    }
    if (source.kind === 'solana') {
        if (fee && !(await onSolana.canReceive(source, treasury)))
            throw new NetworkError(`Moves from ${source.name} are not open yet.`);
        if (!source.id.endsWith((await rpc<string>(source, 'getGenesisHash', [])).slice(0, 32)))
            throw new NetworkError('The server belongs to another network.');
        // The address is new, so its account for USDC has to be opened.
        const rent = BigInt(await rpc<number>(source, 'getMinimumBalanceForRentExemption', [165]));
        const work = (BigInt(limits.units) * limits.microLamportsPerUnit) / 1000000n;
        return {
            coinFee: onSolana.signatureFee + work + rent,
            sign: async (account, deposit) => {
                const { blockhash, lastValidBlockHeight } = await onSolana.newBlockhash(source);
                const message = transferMessage({
                    feePayer: from,
                    from,
                    to: deposit,
                    mint: source.mint,
                    amount,
                    decimals: unitOf(source).decimals,
                    program: source.token?.program,
                    blockhash,
                    open: true,
                    ...limits,
                    ...(fee ? { also: { to: treasury, amount: fee } } : {}),
                });
                const { raw, signature } = signMessage(message, account);
                return { raw, hash: signature, nonce: lastValidBlockHeight };
            },
        };
    }
    await evm.requireNetwork(source);
    const costs = await evm.readCosts(source, from, evm.signedSize, evm.signedSize);
    return {
        coinFee: 2n * gasForTransfer * costs.maxFeePerGas + costs.layerOne,
        sign: async ({ privateKey }, deposit) => {
            const pay = (nonce: number, to: string, value: bigint) => ({
                ...signTransaction(
                    {
                        chainId: source.chainId,
                        nonce,
                        maxFeePerGas: costs.maxFeePerGas,
                        maxPriorityFeePerGas: costs.tip,
                        gas: gasForTransfer,
                        to: source.usdc.contract,
                        value: 0n,
                        data: encodeCall('transfer(address,uint256)', to, value),
                    },
                    privateKey
                ),
                nonce,
            });
            return {
                ...pay(costs.nonce, deposit, amount),
                // Unlike the other networks, Base accepts a payment whenever it is sent, and the address does not work for
                // ever. Later this takes the place of a payment that did not get through.
                cancel: signTransaction(
                    {
                        chainId: source.chainId,
                        nonce: costs.nonce,
                        maxFeePerGas: costs.maxFeePerGas * 3n,
                        maxPriorityFeePerGas: costs.tip * 3n,
                        gas: 21000n,
                        to: from,
                        value: 0n,
                        data: '0x',
                    },
                    privateKey
                ).raw,
                // The fee is only sent after the USDC arrived.
                ...(fee ? { later: { ...pay(costs.nonce + 1, treasury, fee), status: 'sent' as const } } : {}),
            };
        },
    };
}

/** Everything that has to hold before the owner can confirm. */
export async function prepareIntents(order: Order, { coin }: Balance) {
    const { source } = order;
    const { coinFee, sign } = await sideOf(order);
    if (coin < coinFee + (source.kind === 'solana' ? onSolana.smallestBalance : 0n))
        throw new NetworkError(`There is not enough ${source.coin} on ${source.name} for the network fee.`);
    const { least, worth, value } = await askPrice(order, true);
    return {
        least,
        worth,
        value,
        coinFee,
        sign: async (account: Account) => {
            const { deposit, proof } = await askDeposit(order, least);
            return { ...(await sign(account, deposit)), deposit, proof };
        },
    };
}

type State = {
    status?: string;
    swapDetails?: { destinationChainTxHashes?: { hash?: string }[]; nearTxHashes?: string[]; amountOut?: unknown };
};
/** Tell the service where to look, which makes it faster. It also finds the payment without this. */
export const tellService = (deposit: string, hash: string) =>
    ask('/deposit/submit', { depositAddress: deposit, txHash: hash }, 5000).then(
        () => undefined,
        () => undefined
    );
/** What the service says about a move, and the transactions that could have delivered it. */
export type Answer = Awaited<ReturnType<typeof readState>>;
export async function readState(target: UsdcNetwork, deposit: string) {
    const response = await ask(`/status?depositAddress=${encodeURIComponent(deposit)}`);
    if (!response.ok) return undefined;
    const { status, swapDetails: details } = (await response.json()) as State;
    const hashes = [
        ...(details?.destinationChainTxHashes ?? []).map((t) => t?.hash),
        ...(target.kind === 'near' ? [...(details?.nearTxHashes ?? [])].reverse() : []),
    ].filter((hash): hash is string => typeof hash === 'string' && /^[0-9a-zA-Z]{40,100}$/.test(hash));
    const sent = details?.amountOut;
    const got = typeof sent === 'string' && /^\d{1,40}$/.test(sent) ? sent : undefined;
    const arrived = status === 'SUCCESS';
    return { arrived, returned: status === 'REFUNDED', failed: status === 'FAILED', hashes, got };
}
/** Where the owner and the help of the service can look at a move. */
export const intentsLink = (deposit: string) => `https://explorer.near-intents.org/transactions/${deposit}`;
