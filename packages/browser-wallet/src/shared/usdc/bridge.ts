import { encodeCall, fromHex, parseAddress, signTransaction } from '@shared/evm/signing';
import { isKeyAccount } from '@shared/near/wire';
import {
    burnMessage,
    isSolanaAddress,
    newSolanaAccount,
    signMessage,
    solanaPublicKey,
    tokenAccountOf,
} from '@shared/solana/wire';
import * as evm from './evm';
import {
    Answer,
    canBuy,
    isStable,
    isSwap,
    LARGEST_BY_INTENTS,
    LARGEST_PURCHASE,
    prepareIntents,
    readState,
    swapOf,
    tellService,
    viaIntents,
} from './intents';
import { treasuryOnNear } from './intentsConfig';
import * as near from './near';
import {
    Account,
    EvmNetwork,
    NetworkError,
    notEnough,
    rpc,
    SentTransfer,
    Signed,
    SolanaNetwork,
    Token,
    unitOf,
    USDC_DECIMALS,
    UsdcNetwork,
} from './network';
import { usdcNetworkOf } from './networks';
import * as onSolana from './solana';
import { exclusive, loadMoves, loadSent, saveMoves } from './store';
import { sameToken } from './tokens';

/**
 * Move USDC to the same owner on another network. Circle takes it back on the first network and issues it on the other
 * one (CCTP). Circle also delivers it, so the owner needs no coin there. To and from NEAR, NEAR Intents does it. Only the
 * owner can start this, never an agent.
 */
type Service = {
    /** Circle's own number for the network. */
    domain: number;
    /** Who tells prices, and where a move is. */
    api: string;
    /** The contract that takes the USDC back. On Solana it is a program with the same address everywhere. */
    messenger?: string;
    /** The contract that accepts what Circle signed, and issues the USDC. Anyone can call it. */
    transmitter?: string;
    /** Who receives the fee of this wallet. */
    treasury: string;
    /** The most that can move at once. */
    largest?: bigint;
};
const unit = 10n ** BigInt(USDC_DECIMALS);
// https://developers.circle.com/cctp/references/contract-addresses
const onTest = {
    api: 'https://iris-api-sandbox.circle.com',
    messenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
    transmitter: '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275',
    treasury: '0x4147d8AC1c5D193CAE1956FA5Cd199cb0ab33bdf',
};
const real = {
    api: 'https://iris-api.circle.com',
    messenger: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
    transmitter: '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
    treasury: '0x9B99703Ec8AF274074B69C8350E8A397498f6222',
    // Real money starts with small amounts.
    largest: 100n * unit,
};
/** Only these networks can move USDC. */
const services: Record<string, Service | undefined> = {
    'eip155:84532': { ...onTest, domain: 6 },
    'eip155:51': { ...onTest, domain: 18 },
    'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1': {
        domain: 5,
        api: onTest.api,
        treasury: 'ApeG5MxqtV4mnVUojSCB7Y3QakgkeP22ZZ2bovXvoTcm',
    },
    'eip155:8453': { ...real, domain: 6 },
    'eip155:50': { ...real, domain: 18 },
    'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': {
        domain: 5,
        api: real.api,
        treasury: 'ChivxhrvVrqw1gYTvY9H6FvQLb53ScCYow4EuZtHyW9F',
        largest: real.largest,
    },
};
export const serviceOf = ({ id, name }: Pick<UsdcNetwork, 'id' | 'name'>) => {
    const found = services[id];
    if (!found) throw new NetworkError(`USDC cannot be moved from or to ${name} yet.`);
    return found;
};
export const canMove = (from: UsdcNetwork, to: UsdcNetwork) =>
    viaIntents(from, to) || (from.id !== to.id && from.test === to.test && !!services[from.id] && !!services[to.id]);
/** The fee of this wallet: 0.5%. */
export const MOVE_FEE_PERCENT = 0.5;
const feeOf = (amount: bigint) => (amount * BigInt(MOVE_FEE_PERCENT * 100)) / 10000n;
export const SMALLEST_MOVE = unit;
/** The most that can move between two networks at once, in whole USDC. */
export const largestMove = (from: UsdcNetwork, to: UsdcNetwork) => {
    if (viaIntents(from, to)) return LARGEST_BY_INTENTS;
    const largest = services[from.id]?.largest;
    return largest === undefined ? undefined : largest / unit;
};

// Circle hands it over before the first network is final, for a small fee.
const fast = 1000;
type Price = { finalityThreshold: number; minimumFee: number; forwardFee?: { med: number } };
/** What Circle takes for the transfer and for delivering it, out of `burn`. */
async function priceOf(from: Service, to: Service, burn: bigint, opens: boolean) {
    const options = `forward=true${opens ? '&includeRecipientSetup=true' : ''}`;
    const response = await fetch(`${from.api}/v2/burn/USDC/fees/${from.domain}/${to.domain}?${options}`, {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
    }).catch(() => undefined);
    const list: unknown = response?.ok ? await response.json().catch(() => undefined) : undefined;
    const price = Array.isArray(list) ? (list as Price[]).find((p) => p.finalityThreshold === fast) : undefined;
    const delivery = price?.forwardFee?.med;
    if (
        !price ||
        !Number.isSafeInteger(delivery) ||
        Number(delivery) < 0 ||
        !(price.minimumFee >= 0 && price.minimumFee <= 100)
    )
        throw new NetworkError('Circle gave no price for this. Try again in a moment.');
    // `minimumFee` counts in hundredths of a percent and can have decimals.
    const share = (burn * BigInt(Math.ceil(price.minimumFee * 1000)) + 9999999n) / 10000000n;
    const now = BigInt(Number(delivery));
    // The price moves a little all the time. 3% more keeps it valid while the owner reads, and makes sure it is delivered.
    return { least: now + share, most: now + (now * 3n + 99n) / 100n + share };
}

const word = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
/** Ask Circle to deliver, and to open the USDC account of the owner on Solana if there is none. */
function hookFor(owner?: string) {
    const name = [...'cctp-forward'].map((c) => c.charCodeAt(0).toString(16)).join('');
    const length = owner ? 33 : 0;
    return `0x${name.padEnd(48, '0')}00000000${length.toString(16).padStart(8, '0')}${
        owner ? `01${solanaPublicKey(owner)}` : ''
    }`;
}
/** The call that hands USDC to Circle. Its last argument has a length of its own, so it stands at the end. */
export function burnCall(t: {
    amount: bigint;
    domain: number;
    recipient: string;
    token: string;
    maxFee: bigint;
    hook: string;
}) {
    const hook = t.hook.slice(2);
    const words = hook.padEnd(Math.ceil(hook.length / 64) * 64, '0').match(/.{64}/g) ?? [];
    return encodeCall(
        'depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)',
        t.amount,
        BigInt(t.domain),
        t.recipient,
        t.token,
        // Anyone may deliver it. The recipient is fixed.
        0n,
        t.maxFee,
        BigInt(fast),
        256n,
        BigInt(hook.length / 2),
        ...words.map((w) => `0x${w}`)
    );
}

/** A transaction that is signed now and sent when the move has left the first network. */
type Part = Signed & { status: SentTransfer['status'] };
/** What the owner confirms. */
export type PreparedMove = {
    source: UsdcNetwork;
    target: UsdcNetwork;
    from: string;
    to: string;
    /** Everything that leaves the account. */
    amount: bigint;
    /** Whether NEAR Intents brings it there, and not Circle. */
    byIntents: boolean;
    /** The part for this wallet, and the most for who delivers it. */
    fee: bigint;
    delivery: bigint;
    /** What arrives at least. If it `buys`, that is the coin for fees of the other network, and `worth` is its value. */
    least: bigint;
    buys?: boolean;
    /** One of the networks has a token in the place of USDC. Then `delivery` and `worth` count in USDC. */
    swaps?: boolean;
    worth?: bigint;
    /** The most that the first network can take, in its coin. */
    coinFee: bigint;
    sign: (account: Account) => Promise<Signed & { later?: Part; deposit?: string; cancel?: string; proof?: string }>;
};
export type Move = Signed & {
    source: string;
    target: string;
    from: string;
    to: string;
    amount: string;
    fee: string;
    delivery: string;
    least: string;
    /** What arrived, if NEAR Intents said it. */
    got?: string;
    /** USDC that bought the coin for fees of `target`. `least` counts in that coin. */
    buys?: boolean;
    /** A swap on one network: the token that left or arrives in the place of USDC. */
    sells?: Token;
    gets?: Token;
    time: number;
    /** `delivering`: it left the first network for good. `returned`: NEAR Intents could not deliver it, and sent it back. */
    status: 'sent' | 'delivering' | 'arrived' | 'returned' | 'failed' | 'replaced';
    /** The address of NEAR Intents for this move. Circle does the moves without one. */
    deposit?: string;
    /** What NEAR Intents signed for this move, for its help. */
    proof?: string;
    /** Frees the number of a payment to NEAR Intents that did not get through in time. */
    cancel?: string;
    /** NEAR Intents says that something went wrong. */
    trouble?: boolean;
    /** When NEAR Intents was asked last. */
    asked?: number;
    /** The fee, if it needs a transaction of its own. */
    later?: Part;
    /** The owner delivers it, because Circle did not. */
    claim?: Part;
    /** The transaction on the other network. */
    arrival?: string;
};
/** Whether transactions of this move are still open on a network, so that nothing else can use their numbers. */
export const isUnderway = (m: Move, network: UsdcNetwork, address: string) =>
    (m.source === network.id && m.from === address && (m.status === 'sent' || m.later?.status === 'sent')) ||
    (m.target === network.id && m.to === address && m.claim?.status === 'sent');

type Plan = Omit<PreparedMove, 'coinFee' | 'sign' | 'byIntents'> & { burn: bigint; recipient: string; hook: string };
// What is not used is not paid. The networks use at most 40,000, 142,000 and 63,000.
const gasFor = { approve: 70000n, burn: 220000n, fee: 90000n };
async function onEvm(network: EvmNetwork, plan: Plan, held: bigint) {
    const { messenger, domain, treasury } = { ...serviceOf(network), domain: serviceOf(plan.target).domain };
    if (!messenger) throw new NetworkError('Unreadable answer.');
    await evm.requireNetwork(network);
    const token = network.usdc.contract;
    const costs = await evm.readCosts(network, plan.from, evm.signedSize, 750n, evm.signedSize);
    const { nonce, tip, maxFeePerGas, layerOne } = costs;
    const coinFee = (gasFor.approve + gasFor.burn + gasFor.fee) * maxFeePerGas + layerOne;
    if (held < coinFee)
        throw new NetworkError(`There is not enough ${network.coin} on ${network.name} for the network fee.`);
    const sign = async ({ privateKey }: Account) => {
        const signed = (place: number, to: string, gas: bigint, data: string) => ({
            ...signTransaction(
                {
                    chainId: network.chainId,
                    nonce: nonce + place,
                    maxFeePerGas,
                    maxPriorityFeePerGas: tip,
                    gas,
                    to,
                    value: 0n,
                    data,
                },
                privateKey
            ),
            nonce: nonce + place,
        });
        // Exactly this amount, so that nothing stays allowed afterwards.
        const allow = encodeCall('approve(address,uint256)', messenger, plan.burn);
        const burn = burnCall({
            amount: plan.burn,
            domain,
            recipient: plan.recipient,
            token,
            maxFee: plan.delivery,
            hook: plan.hook,
        });
        const pay = encodeCall('transfer(address,uint256)', treasury, plan.fee);
        return {
            first: signed(0, token, gasFor.approve, allow).raw,
            ...signed(1, messenger, gasFor.burn, burn),
            // The fee is only sent after the USDC is on its way.
            later: { ...signed(2, token, gasFor.fee, pay), status: 'sent' as const },
        };
    };
    return { coinFee, sign };
}

const limits = { units: 120000, microLamportsPerUnit: 50000n };
// The message for Circle needs an account of this size.
const messageSize = 460;
async function onSolanaSide(network: SolanaNetwork, plan: Plan, held: bigint) {
    const { treasury } = serviceOf(network);
    const { domain } = serviceOf(plan.target);
    // The fee is part of the transaction, so the transaction fails if nobody can receive it.
    if (!(await onSolana.canReceive(network, treasury)))
        throw new NetworkError(`Moves from ${network.name} are not open yet.`);
    if (!network.id.endsWith((await rpc<string>(network, 'getGenesisHash', [])).slice(0, 32)))
        throw new NetworkError('The server belongs to another network.');
    const rent = BigInt(await rpc<number>(network, 'getMinimumBalanceForRentExemption', [messageSize]));
    // Two signatures: the owner, and the new account for the message.
    const work = (BigInt(limits.units) * limits.microLamportsPerUnit) / 1000000n;
    const coinFee = onSolana.signatureFee * 2n + work + rent;
    if (held < coinFee + onSolana.smallestBalance)
        throw new NetworkError(`There is not enough ${network.coin} on ${network.name} for the network fee.`);
    const sign = async (account: Account) => {
        const event = newSolanaAccount();
        const { blockhash, lastValidBlockHeight } = await onSolana.newBlockhash(network);
        const message = burnMessage({
            from: plan.from,
            mint: network.mint,
            decimals: USDC_DECIMALS,
            blockhash,
            ...limits,
            amount: plan.burn,
            maxFee: plan.delivery,
            domain,
            recipient: fromHex(plan.recipient),
            finality: fast,
            hook: fromHex(plan.hook),
            event: event.address,
            fee: { to: treasury, amount: plan.fee },
        });
        const { raw, signature } = signMessage(message, account, event);
        return { raw, hash: signature, nonce: lastValidBlockHeight };
    };
    return { coinFee, sign };
}

const isAddressOn = ({ kind }: UsdcNetwork, address: string) => {
    if (kind === 'near') return isKeyAccount(address);
    return kind === 'solana' ? isSolanaAddress(address) : parseAddress(address) === address;
};
const readBalance = (network: UsdcNetwork, address: string) => {
    if (network.kind === 'near') return near.getBalance(network, address);
    return network.kind === 'solana' ? onSolana.getBalance(network, address) : evm.getBalance(network, address);
};
const tooSmall = (symbol?: string) =>
    new NetworkError(`The smallest amount is ${symbol ? `1 ${symbol}` : 'worth 1 USDC'}.`);
/** Some networks open an account for each token first. Without one for a token, this wallet takes no fee in it. */
const takesFee = async (source: UsdcNetwork, treasury: string) => {
    if (!source.token || source.kind === 'evm') return true;
    return source.kind === 'near' ? near.canReceive(source, treasury) : onSolana.canReceive(source, treasury);
};
/** Everything that has to hold before the owner can confirm. `to` is always an account of the same owner. */
export async function prepareMove(
    source: UsdcNetwork,
    target: UsdcNetwork,
    from: string,
    to: string,
    amount: bigint,
    buys = false
): Promise<PreparedMove> {
    const swapped = !buys && isSwap({ source, target });
    const possible = () => {
        if (buys) return !source.token && !target.token && canBuy(source, target);
        return swapped ? swapOf(source) === target : canMove(source, target);
    };
    if (!possible()) throw new NetworkError('Choose another network.');
    if (!isAddressOn(target, to)) throw new NetworkError('This is not a valid address.');
    const { symbol } = unitOf(source);
    // A token that is not worth a dollar is measured when its price is known.
    const counts = isStable(source);
    if (amount <= 0n || (counts && amount < SMALLEST_MOVE)) throw tooSmall(counts ? symbol : undefined);
    const most = swapped ? LARGEST_BY_INTENTS : largestMove(source, target);
    const largest = buys ? LARGEST_PURCHASE : most;
    if (counts && largest !== undefined && amount > largest * unit)
        throw new NetworkError(
            `For now you can ${buys || swapped ? 'use' : 'move'} at most ${largest} ${symbol} at once.`
        );
    const held = await readBalance(source, from);
    if (held.usdc < amount) throw notEnough(source);
    if (held.coin === 0n)
        throw new NetworkError(
            `${buys || swapped ? 'This' : 'Moving'} needs a little ${source.coin} on ${
                source.name
            } for the network fee.`
        );
    // NEAR refuses a transfer to oneself, so the account that receives the fee there pays none.
    const treasury = source.kind === 'near' ? treasuryOnNear : serviceOf(source).treasury;
    const isFree = (source.kind === 'near' && from === treasury) || !(await takesFee(source, treasury));
    const fee = isFree ? 0n : feeOf(amount);
    const burn = amount - fee;
    if (buys || swapped || viaIntents(source, target)) {
        const order = { source, target, from, to, amount: burn, fee, treasury, buys };
        const { least, worth, value, coinFee, sign } = await prepareIntents(order, held);
        if (swapped && !counts) {
            if (value < (SMALLEST_MOVE * 98n) / 100n) throw tooSmall();
            if (value > LARGEST_BY_INTENTS * unit)
                throw new NetworkError(`For now you can swap at most ${LARGEST_BY_INTENTS} USDC worth at once.`);
        }
        const delivery = value > worth ? value - worth : 0n;
        const what = { ...(buys ? { buys, worth } : {}), ...(swapped ? { swaps: true, worth } : {}) };
        const parts = { amount, fee, delivery, least, coinFee, ...what };
        return { source, target, from, to, byIntents: true, ...parts, sign };
    }
    if (source.kind === 'near' || target.kind === 'near') throw new NetworkError('Choose another network.');
    const [here, there] = [serviceOf(source), serviceOf(target)];
    const opens = target.kind === 'solana' && !(await onSolana.canReceive(target, to));
    const { most: delivery } = await priceOf(here, there, burn, opens);
    if (delivery * 2n > burn)
        throw new NetworkError('The delivery costs more than half of this. Move a larger amount.');
    const plan: Plan = {
        source,
        target,
        from,
        to,
        amount,
        fee,
        delivery,
        least: burn - delivery,
        burn,
        recipient: `0x${target.kind === 'solana' ? solanaPublicKey(tokenAccountOf(to, target.mint)) : word(to)}`,
        hook: hookFor(opens ? to : undefined),
    };
    const { coinFee, sign } = await (source.kind === 'solana'
        ? onSolanaSide(source, plan, held.coin)
        : onEvm(source, plan, held.coin));
    return {
        source,
        target,
        from,
        to,
        amount,
        byIntents: false,
        fee,
        delivery,
        least: plan.least,
        coinFee,
        sign: async (account) => {
            // The owner may have looked at the prices for a while.
            if ((await priceOf(here, there, burn, opens)).least > delivery)
                throw new NetworkError('The price of the delivery went up. Go back and check the new amounts.');
            return sign(account);
        },
    };
}

const broadcast = async (network: UsdcNetwork, { first, raw }: Signed) => {
    if (network.kind === 'solana') return onSolana.broadcast(network, raw);
    if (network.kind === 'near') return near.broadcast(network, { raw });
    if (first) await evm.broadcast(network, first).catch(() => undefined);
    return evm.broadcast(network, raw);
};
/** Wakes the background up until every move has arrived. */
export const moveAlarm = 'usdc-moves';
/** Sign and send what the owner confirmed. It is recorded first, so a lost answer never leads to a second move. */
export const sendMove = (account: Account, prepared: PreparedMove) =>
    exclusive(async () => {
        const { source, target, from } = prepared;
        if (account.address !== from) throw new NetworkError('This account cannot sign this transaction.');
        const all = await loadMoves();
        const open = (await loadSent()).some((t) => t.network === source.id && t.from === from && t.status === 'sent');
        if (open || all.some((m) => isUnderway(m, source, from)))
            throw new NetworkError('Wait until the last transfer is confirmed.');
        const move: Move = {
            ...(await prepared.sign(account)),
            source: source.id,
            target: target.id,
            from,
            to: prepared.to,
            amount: prepared.amount.toString(),
            fee: prepared.fee.toString(),
            delivery: prepared.delivery.toString(),
            least: prepared.least.toString(),
            ...(prepared.buys ? { buys: true } : {}),
            ...(source.token ? { sells: source.token } : {}),
            ...(target.token ? { gets: target.token } : {}),
            time: Date.now(),
            status: 'sent',
        };
        await saveMoves([move, ...all]);
        chrome.alarms.create(moveAlarm, { periodInMinutes: 1 });
        // A refusal or a lost answer is cleared up by `followMoves`, which asks the chain.
        await broadcast(source, move).catch(() => undefined);
        return move;
    });

type CircleMessage = {
    status?: string;
    message?: string;
    attestation?: string | null;
    forwardTxHash?: string | null;
    destinationMintTxHash?: string | null;
};
/** What Circle knows about a transaction that handed USDC to it. */
export async function readMessage(source: UsdcNetwork, hash: string): Promise<CircleMessage | undefined> {
    const { api, domain } = serviceOf(source);
    const response = await fetch(`${api}/v2/messages/${domain}?transactionHash=${hash}`, {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return undefined;
    return ((await response.json()) as { messages?: CircleMessage[] }).messages?.[0];
}
/** Whoever delivers says where to look. Only the network itself says that it arrived. */
async function confirmArrival(target: UsdcNetwork, to: string, arrival: unknown) {
    if (typeof arrival !== 'string' || !/^[0-9a-zA-Z]{40,100}$/.test(arrival)) return undefined;
    if (target.kind === 'near') return (await near.wentThrough(target, arrival, to)) ? arrival : undefined;
    if (target.kind === 'solana') {
        const { value } = await rpc<{ value: ({ err: unknown; confirmationStatus: string | null } | null)[] }>(
            target,
            'getSignatureStatuses',
            [[arrival], { searchTransactionHistory: true }]
        );
        const [status] = value;
        return status && !status.err && status.confirmationStatus !== 'processed' ? arrival : undefined;
    }
    const receipt = await rpc<{ status: string } | null>(target, 'eth_getTransactionReceipt', [arrival]);
    return receipt && evm.number(receipt.status) === 1n ? arrival : undefined;
}
/** What became of a move that left the first network. */
async function findEnd(
    source: UsdcNetwork,
    target: UsdcNetwork,
    move: Move,
    state?: Answer
): Promise<Partial<Move> | undefined> {
    if (move.deposit) {
        // Nothing was delivered, so there is no fee.
        if (state?.returned) return { status: 'returned', later: undefined };
        const hashes = state?.arrived ? state.hashes.slice(0, 3) : [];
        const seen = await Promise.all(
            hashes.map((hash) => confirmArrival(target, move.to, hash).catch(() => undefined))
        );
        const arrival = seen.find(Boolean);
        // The offer was signed for at least `least`, so a smaller number is a mistake.
        const got = state?.got && BigInt(state.got) >= BigInt(move.least) ? state.got : undefined;
        return arrival ? { status: 'arrived', arrival, got } : { trouble: !!state?.failed };
    }
    const found = await readMessage(source, move.hash);
    const arrival = await confirmArrival(target, move.to, found?.destinationMintTxHash ?? found?.forwardTxHash);
    return arrival ? { status: 'arrived', arrival } : undefined;
}
// The next number of the account belongs to the fee. After this time it is free again, and the fee is not taken.
const FEE_WAITS = 30 * 60000;
// The address of NEAR Intents works for three days. A payment to it that is not in a block by then is never sent again.
const DEPOSIT_WAITS = 60 * 60000;
const DAY = 24 * 3600000;
/** Whether to ask NEAR Intents now. After a day it is enough to ask every hour. */
const isDue = (m: Move) =>
    !!m.deposit && m.status === 'delivering' && (Date.now() - m.time < DAY || Date.now() - (m.asked ?? 0) > 60 * 60000);
const followPart = (network: UsdcNetwork, from: string, part: Signed): Promise<SentTransfer['status']> => {
    const sent = { ...part, from } as SentTransfer;
    if (network.kind === 'solana') return onSolana.follow(network, sent);
    return network.kind === 'near' ? near.follow(network, sent) : evm.follow(network, sent);
};
async function step(move: Move, state?: Answer): Promise<Move> {
    const [source, target] = [usdcNetworkOf(move.source), usdcNetworkOf(move.target)];
    if (!source || !target) return move;
    if (move.status === 'sent') {
        // Both transactions are sent again, because the second one waits for the first.
        if (move.first && source.kind === 'evm') await evm.broadcast(source, move.first).catch(() => undefined);
        const expired = !!move.deposit && source.kind === 'evm' && Date.now() - move.time > DEPOSIT_WAITS;
        // The hash stays the one of the payment, so this still sees it if it got through after all.
        const status = await followPart(source, move.from, expired ? { ...move, raw: move.cancel ?? '' } : move);
        if (status === 'sent') return move;
        if (status === 'done') {
            const next: Move = { ...move, status: 'delivering' };
            return move.deposit ? next : step(next);
        }
        // Nothing left the account, so there is no fee.
        return { ...move, status, later: undefined };
    }
    let next = move;
    if (move.deposit && move.status === 'delivering') {
        const asked = state ? { asked: Date.now() } : undefined;
        next = { ...next, ...asked, ...(await findEnd(source, target, move, state).catch(() => undefined)) };
        // Also if it arrived meanwhile: the fee was signed for the prices of that time, and could block the account.
        if (Date.now() - move.time > FEE_WAITS) next = { ...next, later: undefined };
        if (next.status === 'delivering') return next;
    }
    if (next.later?.status === 'sent') {
        const status = await followPart(source, move.from, next.later).catch(() => 'sent' as const);
        const gaveUp = status === 'sent' && !!move.deposit && Date.now() - move.time > 2 * FEE_WAITS;
        next = { ...next, later: gaveUp ? undefined : { ...next.later, status } };
    }
    if (move.claim?.status === 'sent') {
        const status = await followPart(target, move.to, move.claim).catch(() => 'sent' as const);
        next = { ...next, claim: { ...move.claim, status } };
        if (status === 'done') next = { ...next, status: 'arrived', arrival: move.claim.hash };
    }
    if (next.status === 'delivering') {
        next = { ...next, ...(await findEnd(source, target, move).catch(() => undefined)) };
    }
    return next;
}
const isOpen = (m: Move) =>
    m.status === 'sent' || m.status === 'delivering' || m.later?.status === 'sent' || m.claim?.status === 'sent';
/** Ask the networks about moves that are not finished. Needs no key, so it also runs while the wallet is locked. */
export async function followMoves(): Promise<boolean> {
    const before = await loadMoves();
    if (!before.some(isOpen)) return false;
    // Payments of agents wait for the same lock, so NEAR Intents is asked before it, however long it takes.
    const answers = new Map<string, Answer>();
    await Promise.all(
        before.filter(isDue).map(async (m) => {
            const target = usdcNetworkOf(m.target);
            if (target) answers.set(m.hash, await readState(target, m.deposit as string).catch(() => undefined));
        })
    );
    const { open, left } = await exclusive(async () => {
        const all = await loadMoves();
        const next = await Promise.all(all.map((m) => (isOpen(m) ? step(m, answers.get(m.hash)).catch(() => m) : m)));
        await saveMoves(next);
        return {
            open: next.some(isOpen),
            left: next.filter((m, i) => m.deposit && m.status === 'delivering' && all[i].status === 'sent'),
        };
    });
    if (!left.length) return open;
    await Promise.all(left.map((m) => tellService(m.deposit as string, m.hash)));
    return followMoves();
}
/** Whether a move took USDC, or the token in its place, out of an account. */
export const leaves = (m: Move, network: UsdcNetwork, address: string) =>
    m.source === network.id && m.from === address && sameToken(m.sells, network.token);
/** The moves that left or reach an account. */
export const movesOf = async (network: UsdcNetwork, address: string) =>
    (await loadMoves()).filter(
        (m) =>
            leaves(m, network, address) ||
            (m.target === network.id && m.to === address && m.status !== 'returned' && sameToken(m.gets, network.token))
    );
