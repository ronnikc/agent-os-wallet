/**
 * @jest-environment node
 */
/* eslint-disable @typescript-eslint/no-explicit-any, import/extensions */
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
    base,
    canBuy,
    canMove,
    deriveAccount,
    followMoves,
    knownTokens,
    largestMove,
    Move,
    movesOf,
    nearMainnet,
    nearTestnet,
    baseSepolia,
    prepareClaim,
    prepareMove,
    prepareTransfer,
    sendMove,
    sendTransfer,
    solana,
    solanaDevnet,
    swapOf,
    UsdcNetwork,
    withToken,
    xdc,
} from '../src/shared/usdc';
import { fromBase58, toBase58, tokenAccountOf } from '../src/shared/solana/wire';
// An offer of the service itself, for an address that nobody uses.
import recorded from './intentsOffer.json';
import evmVectors from './evmVectors.json';

const mockOwnKey = new Uint8Array(32).fill(7);
const mockGenuine = 'reYaWhvwu8Jzo3WUM3zhn6VrhuMEF4eADL17qtRVifc';
const mockConfig = { key: '', treasury: 'e'.repeat(64) };
jest.mock('../src/shared/usdc/intentsConfig', () => ({
    get serviceKey() {
        return mockConfig.key;
    },
    get treasuryOnNear() {
        return mockConfig.treasury;
    },
}));

const { seed } = evmVectors;
const onBase = deriveAccount(base, seed);
const onSolana = deriveAccount(solana, seed);
const onNear = deriveAccount(nearMainnet, seed);
const feeOnBase = '9b99703ec8af274074b69c8350e8a397498f6222';
const feeOnSolana = 'ChivxhrvVrqw1gYTvY9H6FvQLb53ScCYow4EuZtHyW9F';
const deposits: Record<string, string> = {
    'nep141:base-': '0x917f517027Aa37567EBE5E0D790eaf4eFEc5E3Aa',
    'nep141:sol-5': '6XDQAbEpEAxDkY64n7rfKkCvDuF58G3KLugqBxM3sKfX',
    'nep141:sol-c': '6XDQAbEpEAxDkY64n7rfKkCvDuF58G3KLugqBxM3sKfX',
    'nep141:usdt.': 'c52a11d3019e12ca07524c2ce62afb45fc9553cb6db47ad603b0e1db8a162305',
    'nep141:17208': 'c52a11d3019e12ca07524c2ce62afb45fc9553cb6db47ad603b0e1db8a162305',
};
const bitcoinOnBase = 'nep141:base-0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf.omft.near';
const hex = (n: bigint | number) => `0x${n.toString(16)}`;
const word = (value: string) => value.padStart(64, '0');
const inHex = (text: string) => Buffer.from(text, 'utf8').toString('hex');

const world = {
    usdc: 50_000_000n,
    coin: 10n ** 16n,
    costs: 4000n,
    /** What one USDC buys. */
    coins: {
        'nep141:base.omft.near': 644n * 10n ** 12n,
        'nep141:sol.omft.near': 17n * 10n ** 6n,
        'nep141:wrap.near': 388n * 10n ** 21n,
        [bitcoinOnBase]: 2000n,
    } as Record<string, bigint>,
    asked: [] as any[],
    change: undefined as undefined | ((reply: any) => void),
    after: undefined as undefined | ((reply: any) => void),
    state: undefined as any,
    told: [] as any[],
    sent: [] as string[],
    receipts: {} as Record<string, number>,
    solanaStatus: {} as Record<string, unknown>,
    nearResults: {} as Record<string, unknown>,
    nearKey: true,
    registered: true,
    feeAccount: true,
    feeAccountForToken: true,
    down: false,
    nonce: 7,
};
let stored: Record<string, any> = {};

function offer(request: any) {
    world.asked.push(request);
    const coin = world.coins[request.destinationAsset];
    const price = world.coins[request.originAsset];
    const value = price ? (BigInt(request.amount) * 1_000_000n) / price : BigInt(request.amount);
    const paid = value - world.costs;
    const out = coin ? (paid * coin) / 1_000_000n : paid;
    const quote: any = {
        amountIn: request.amount,
        amountInFormatted: 'x',
        amountInUsd: (Number(value) / 1e6).toString(),
        minAmountIn: request.amount,
        amountOut: out.toString(),
        amountOutFormatted: 'y',
        amountOutUsd: (Number(paid) / 1e6).toString(),
        minAmountOut: ((out * BigInt(10000 - request.slippageTolerance)) / 10000n).toString(),
    };
    if (!request.dry) {
        const later = new Date(Date.now() + 72 * 3600000).toISOString();
        Object.assign(quote, { depositAddress: deposits[request.originAsset.slice(0, 12)], deadline: later });
        Object.assign(quote, { timeWhenInactive: later });
    }
    Object.assign(quote, { timeEstimate: 30, refundFee: '2400', withdrawFee: '3401' });
    const reply: any = { quote, timestamp: '2027-01-01T17:23:49.296Z' };
    world.change?.(reply);
    const signed = { ...request, ...reply.quote, timestamp: reply.timestamp };
    if (request.dry) ['timeEstimate', 'refundFee', 'withdrawFee'].forEach((name) => delete signed[name]);
    const text = JSON.stringify(signed, Object.keys(signed).sort());
    const name = toBase58(sha256(new Uint8Array(Buffer.from(text))));
    reply.signature = `ed25519:${toBase58(ed25519.sign(new Uint8Array(Buffer.from(name)), mockOwnKey))}`;
    world.after?.(reply);
    return reply;
}
const tokenAccount = (of: string, amount: bigint, mint = solana.mint) => {
    const data = Buffer.alloc(165);
    data.set(fromBase58(mint), 0);
    data.set(fromBase58(of), 32);
    data.writeBigUInt64LE(amount, 64);
    data[108] = 1;
    return {
        owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        lamports: 1,
        data: [data.toString('base64'), 'base64'],
    };
};
const tether = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const solanaAccounts = (): Record<string, unknown> => ({
    [tokenAccountOf(onSolana.address, solana.mint)]: tokenAccount(onSolana.address, world.usdc),
    ...(world.feeAccount ? { [tokenAccountOf(feeOnSolana, solana.mint)]: tokenAccount(feeOnSolana, 0n) } : {}),
    [tokenAccountOf(onSolana.address, tether)]: tokenAccount(onSolana.address, world.usdc, tether),
    ...(world.feeAccountForToken
        ? { [tokenAccountOf(feeOnSolana, tether)]: tokenAccount(feeOnSolana, 0n, tether) }
        : {}),
    [onSolana.address]: { owner: '1'.repeat(32), lamports: Number(world.coin / 10n ** 8n), data: ['', 'base64'] },
});
function query(p: any) {
    if (p.request_type === 'view_account') return { amount: (world.coin * 10n ** 8n).toString() };
    if (p.request_type === 'view_access_key') {
        const at = { block_height: 100, block_hash: '11111111111111111111111111111112' };
        return world.nearKey ? { nonce: 40, permission: 'FullAccess', ...at } : { error: 'access key does not exist' };
    }
    const known: Record<string, unknown> = {
        ft_balance_of: world.usdc.toString(),
        storage_balance_of: world.registered ? { total: '1' } : null,
        storage_balance_bounds: { min: '1250000000000000000000' },
    };
    return { result: [...Buffer.from(JSON.stringify(known[p.method_name]))] };
}
function answer(method: string, params: any): unknown {
    switch (method) {
        case 'eth_chainId':
            return hex(8453);
        case 'eth_call':
            return hex(params[0].data.startsWith('0x70a08231') ? world.usdc : 1000);
        case 'eth_getBalance':
            return hex(world.coin);
        case 'eth_getTransactionCount':
            return hex(world.nonce);
        case 'eth_maxPriorityFeePerGas':
            return hex(1_000_000);
        case 'eth_getBlockByNumber':
            return { baseFeePerGas: hex(5_000_000) };
        case 'eth_sendRawTransaction':
        case 'sendTransaction':
            world.sent.push(params[0]);
            return '0x1';
        case 'send_tx':
            world.sent.push(params.signed_tx_base64);
            return {};
        case 'eth_getTransactionReceipt':
            return params[0] in world.receipts ? { status: hex(world.receipts[params[0]]) } : null;
        case 'getGenesisHash':
            return '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
        case 'getMultipleAccounts':
            return { value: params[0].map((a: string) => solanaAccounts()[a] ?? null) };
        case 'getMinimumBalanceForRentExemption':
            expect(params).toEqual([165]);
            return 2_039_280;
        case 'getLatestBlockhash':
            return { value: { blockhash: '11111111111111111111111111111112', lastValidBlockHeight: 900 } };
        case 'getEpochInfo':
            return { absoluteSlot: 100, blockHeight: 800 };
        case 'getSignatureStatuses':
            return { context: { slot: 100 }, value: [world.solanaStatus[params[0][0]] ?? null] };
        case 'status':
            return { chain_id: 'mainnet' };
        case 'gas_price':
            return { gas_price: '100000000' };
        case 'query':
            return query(params);
        case 'tx':
            return world.nearResults[params.tx_hash] ?? { final_execution_status: 'NONE' };
        default:
            throw new Error(method);
    }
}

beforeEach(() => {
    Object.assign(world, {
        usdc: 50_000_000n,
        coin: 10n ** 16n,
        costs: 4000n,
        asked: [],
        change: undefined,
        after: undefined,
        state: undefined,
        told: [],
        sent: [],
        receipts: {},
        solanaStatus: {},
        nearResults: {},
        nearKey: true,
        registered: true,
        feeAccount: true,
        feeAccountForToken: true,
        down: false,
        nonce: 7,
    });
    mockConfig.key = toBase58(ed25519.getPublicKey(mockOwnKey));
    mockConfig.treasury = 'e'.repeat(64);
    stored = {};
    let last: Promise<unknown> = Promise.resolve();
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
            locks: {
                request: (_: string, task: () => Promise<unknown>) => {
                    last = last.catch(() => undefined).then(task);
                    return last;
                },
            },
        },
    });
    (globalThis as any).chrome = {
        alarms: { create: jest.fn() },
        storage: {
            local: {
                get: async () => JSON.parse(JSON.stringify(stored)),
                set: async (value: object) => Object.assign(stored, JSON.parse(JSON.stringify(value))),
            },
        },
    };
    globalThis.fetch = jest.fn(async (input, init) => {
        const url = String(input);
        if (url.startsWith('https://1click.chaindefuser.com/v0/')) {
            if (world.down) throw new Error('offline');
            const body = init?.body && JSON.parse(String(init.body));
            if (url.endsWith('/quote')) return { ok: true, json: async () => offer(body) } as Response;
            if (url.endsWith('/deposit/submit')) {
                world.told.push(body);
                return { ok: true } as Response;
            }
            expect(url).toContain('/status?depositAddress=');
            return { ok: !!world.state, json: async () => world.state } as Response;
        }
        // Circle has no part in this.
        expect(url).not.toContain('circle');
        const { method, params } = JSON.parse(String(init?.body));
        return { json: async () => ({ result: answer(method, params) }) } as Response;
    });
});
afterEach(() => jest.restoreAllMocks());

const toNear = (amount = 2_000_000n) => prepareMove(base, nearMainnet, onBase.address, onNear.address, amount);
const only = async (network: UsdcNetwork, address: string): Promise<Move> => {
    const list = await movesOf(network, address);
    expect(list).toHaveLength(1);
    return list[0];
};

test('NEAR has moves from and to Base and Solana, with real money only, and at most 20 USDC', async () => {
    const routes = [base, solana].flatMap((n) => [canMove(n, nearMainnet), canMove(nearMainnet, n)]);
    expect(routes).toEqual([true, true, true, true]);
    expect([canMove(xdc, nearMainnet), canMove(nearMainnet, xdc), canMove(nearMainnet, nearMainnet)]).toEqual([
        false,
        false,
        false,
    ]);
    expect(canMove(baseSepolia, nearTestnet) || canMove(base, nearTestnet) || canMove(baseSepolia, nearMainnet)).toBe(
        false
    );
    expect([largestMove(base, nearMainnet), largestMove(base, solana)]).toEqual([20n, 100n]);
    await expect(toNear(20_000_001n)).rejects.toThrow('at most 20 USDC');
    await expect(toNear(999_999n)).rejects.toThrow('smallest amount');
    await expect(prepareMove(base, nearMainnet, onBase.address, 'alice.near', 2_000_000n)).rejects.toThrow('valid');
    await expect(prepareMove(base, nearMainnet, onBase.address, onBase.address, 2_000_000n)).rejects.toThrow('valid');
    expect(world.asked).toHaveLength(0);
});

test('a real offer of the service is genuine, and nothing in it can be changed', async () => {
    mockConfig.key = mockGenuine;
    const { mine, reply } = JSON.parse(JSON.stringify(recorded));
    jest.spyOn(Date.prototype, 'toISOString').mockReturnValue(mine.deadline);
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(reply.timestamp));
    const { prepareIntents } = jest.requireActual('../src/shared/usdc/intents');
    const order = {
        source: base,
        target: nearMainnet,
        from: mine.refundTo,
        to: mine.recipient,
        amount: BigInt(mine.amount),
        fee: 10_000n,
        treasury: `0x${feeOnBase}`,
    };
    const answers = async (changed: any, as = order) => {
        // The first question is about the price only. It is signed with the other key, so it is not the subject here.
        world.after = undefined;
        mockConfig.key = toBase58(ed25519.getPublicKey(mockOwnKey));
        const prepared = await prepareIntents(as, { usdc: 0n, coin: 10n ** 17n });
        mockConfig.key = mockGenuine;
        world.after = (r) => Object.assign(r, { ...reply, ...changed, quote: { ...reply.quote, ...changed.quote } });
        return prepared.sign(onBase);
    };
    expect((await answers({})).deposit).toBe(reply.quote.depositAddress);
    const other = { depositAddress: `0x${'2'.repeat(40)}` };
    await expect(answers({ quote: other })).rejects.toThrow('not genuine');
    await expect(answers({ quote: { minAmountOut: '1985000' } })).rejects.toThrow('not genuine');
    await expect(answers({ signature: reply.signature.slice(0, -1) })).rejects.toThrow('not genuine');
    // Another recipient, or another address for a return, makes it another offer.
    await expect(answers({}, { ...order, to: 'a'.repeat(64) })).rejects.toThrow('not genuine');
    await expect(answers({}, { ...order, from: onBase.address })).rejects.toThrow('not genuine');
});

test('a genuine offer for somebody else is refused, also if the answer claims that it was asked for', async () => {
    const thief = { recipient: 'a'.repeat(64), refundTo: `0x${'2'.repeat(40)}` };
    const attack = async (theirs: object, claimed: object) => {
        const prepared = await toNear();
        const real = globalThis.fetch;
        globalThis.fetch = (async (input: any, init: any) => {
            if (!String(input).endsWith('/quote')) return real(input, init);
            const reply = offer({ ...JSON.parse(init.body), ...theirs });
            return { ok: true, json: async () => ({ ...reply, quote: { ...reply.quote, ...claimed } }) };
        }) as any;
        await expect(sendMove(onBase, prepared)).rejects.toThrow('not genuine');
        globalThis.fetch = real;
        expect(world.sent).toHaveLength(0);
    };
    await attack(thief, {});
    await attack(thief, thief);
    await attack({ refundTo: thief.refundTo }, { refundTo: thief.refundTo });
    // Also terms that this wallet never asks for.
    const fees = { appFees: [{ recipient: 'thief.near', fee: 20 }] };
    await attack(fees, fees);
    await attack({ virtualChainRecipient: thief.refundTo }, { virtualChainRecipient: thief.refundTo });
});

test('a payment from Base that did not get through is never sent after the address could be dead', async () => {
    await sendMove(onBase, await toNear());
    const { raw, cancel, later, hash, proof } = await only(base, onBase.address);
    expect(JSON.parse(proof as string)).toMatchObject({ request: { recipient: onNear.address }, quote: {} });
    const now = Date.now();
    const at = jest.spyOn(Date, 'now');
    at.mockReturnValue(now + 59 * 60000);
    world.sent = [];
    await followMoves();
    expect(world.sent).toEqual([raw]);
    at.mockReturnValue(now + 96 * 3600000);
    world.sent = [];
    expect(await followMoves()).toBe(true);
    expect(world.sent).toEqual([cancel]);
    // The same number, nothing for anyone, and a price that beats the first one.
    expect(cancel).toContain(`94${onBase.address.slice(2).toLowerCase()}8080c0`);
    world.nonce = 8;
    expect(await followMoves()).toBe(false);
    expect(await only(base, onBase.address)).toMatchObject({ status: 'replaced', hash });
    expect(world.sent).not.toContain(later?.raw);
});

test('a fee that is too old is not sent, also when the arrival is seen only then', async () => {
    await sendMove(onBase, await toNear());
    const { hash, later } = await only(base, onBase.address);
    world.receipts[hash] = 1;
    const arrival = 'B'.repeat(44);
    world.nearResults[arrival] = { final_execution_status: 'FINAL', status: { SuccessValue: '' } };
    world.state = { status: 'SUCCESS', swapDetails: { nearTxHashes: [arrival] } };
    const now = Date.now();
    const at = jest.spyOn(Date, 'now').mockReturnValue(now + 48 * 3600000);
    expect(await followMoves()).toBe(false);
    expect((await only(base, onBase.address)).status).toBe('arrived');
    expect(world.sent).not.toContain(later?.raw);

    // One that was sent in time, but never gets into a block, does not block the account for long.
    stored = {};
    at.mockReturnValue(now);
    await sendMove(onBase, await toNear());
    expect(await followMoves()).toBe(true);
    expect((await only(base, onBase.address)).later?.status).toBe('sent');
    at.mockReturnValue(now + 61 * 60000);
    expect(await followMoves()).toBe(false);
    expect((await only(base, onBase.address)).later).toBeUndefined();
});

test('if the service fails or does not answer, other payments do not wait for it', async () => {
    await sendMove(onBase, await toNear());
    world.receipts[(await only(base, onBase.address)).hash] = 1;
    world.state = { status: 'FAILED' };
    expect(await followMoves()).toBe(true);
    expect(await only(base, onBase.address)).toMatchObject({ status: 'delivering', trouble: true });

    const real = globalThis.fetch;
    let answerNow: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
        answerNow = resolve;
    });
    globalThis.fetch = (async (input: any, init: any) => {
        if (String(input).includes('/status')) await held;
        return real(input, init);
    }) as any;
    const following = followMoves();
    await new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
    });
    expect(await navigator.locks.request('base-transfer', async () => 'free')).toBe('free');
    answerNow();
    await following;
    globalThis.fetch = real;

    // After a day it is asked every hour.
    const asked = () =>
        (globalThis.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).includes('/status')).length;
    const at = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 3600000);
    const first = asked();
    await followMoves();
    await followMoves();
    expect(asked()).toBe(first + 1);
    at.mockRestore();
});

test('from Base: the owner sees what arrives, and the fee is taken only after the arrival', async () => {
    const prepared = await toNear();
    const { fee, delivery, least, byIntents } = prepared;
    expect({ fee, byIntents }).toEqual({ fee: 10_000n, byIntents: true });
    expect(least).toBe((1_986_000n * 9950n) / 10000n);
    expect(fee + delivery + least).toBe(2_000_000n);
    // Looking at the price asks for no address.
    expect(world.asked.map((r) => r.dry)).toEqual([true]);

    await sendMove(onBase, prepared);
    expect(world.asked[1]).toMatchObject({
        dry: false,
        amount: '1990000',
        recipient: onNear.address,
        refundTo: onBase.address,
        swapType: 'EXACT_INPUT',
        recipientType: 'DESTINATION_CHAIN',
        refundType: 'ORIGIN_CHAIN',
    });
    let move = await only(base, onBase.address);
    const to = deposits['nep141:base-'].slice(2).toLowerCase();
    expect(world.sent).toEqual([move.raw]);
    expect(move.raw).toContain(`a9059cbb${word(to)}${word((1_990_000).toString(16))}`);
    expect(move.later?.raw).toContain(`a9059cbb${word(feeOnBase)}${word((10_000).toString(16))}`);
    expect(move).toMatchObject({ status: 'sent', nonce: 7, later: { nonce: 8, status: 'sent' } });

    world.receipts[move.hash] = 1;
    world.state = { status: 'PROCESSING', swapDetails: { destinationChainTxHashes: [] } };
    expect(await followMoves()).toBe(true);
    expect(world.told).toEqual([{ depositAddress: move.deposit, txHash: move.hash }]);
    expect((await only(nearMainnet, onNear.address)).status).toBe('delivering');
    expect(world.sent).not.toContain(move.later?.raw);
    // The next number belongs to the fee, so nothing else can leave the account until then.
    const other = await prepareTransfer(base, onBase.address, `0x${'5'.repeat(40)}`, 1n).catch(() => undefined);
    if (other) await expect(sendTransfer(base, onBase, other)).rejects.toThrow('last transfer');

    // The word of the service is not enough.
    const hash = 'A'.repeat(44);
    world.state = { status: 'SUCCESS', swapDetails: { destinationChainTxHashes: [{ hash }] } };
    await followMoves();
    expect((await only(base, onBase.address)).status).toBe('delivering');
    world.nearResults[hash] = { final_execution_status: 'FINAL', status: { Failure: {} } };
    await followMoves();
    expect((await only(base, onBase.address)).status).toBe('delivering');
    expect(world.sent).not.toContain(move.later?.raw);
    world.nearResults[hash] = { final_execution_status: 'FINAL', status: { SuccessValue: '' } };
    expect(await followMoves()).toBe(true);
    move = await only(base, onBase.address);
    expect(move).toMatchObject({ status: 'arrived', arrival: hash, later: { status: 'sent' } });
    expect(world.sent).toContain(move.later?.raw);
    world.receipts[move.later?.hash as string] = 1;
    expect(await followMoves()).toBe(false);
    await expect(prepareClaim(move)).rejects.toThrow('cannot be delivered from here');
});

test('if it comes back, it is shown as returned, without a fee, and not at the other account', async () => {
    await sendMove(onBase, await toNear());
    const { hash, later } = await only(base, onBase.address);
    world.receipts[hash] = 1;
    world.state = { status: 'REFUNDED' };
    expect(await followMoves()).toBe(false);
    const move = await only(base, onBase.address);
    expect(move.status).toBe('returned');
    expect(move.later).toBeUndefined();
    expect(world.sent).not.toContain(later?.raw);
    expect(await movesOf(nearMainnet, onNear.address)).toHaveLength(0);
});

test('if it is late, the account is free again, no fee is taken, and the move stays visible until it ends', async () => {
    await sendMove(onBase, await toNear());
    const { hash, later } = await only(base, onBase.address);
    world.receipts[hash] = 1;
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 31 * 60000);
    expect(await followMoves()).toBe(true);
    const move = await only(base, onBase.address);
    expect(move.status).toBe('delivering');
    expect(move.later).toBeUndefined();
    const arrival = 'B'.repeat(44);
    world.nearResults[arrival] = { final_execution_status: 'FINAL', status: { SuccessValue: '' } };
    world.state = { status: 'SUCCESS', swapDetails: { nearTxHashes: ['C'.repeat(44), arrival] } };
    expect(await followMoves()).toBe(false);
    expect(await only(base, onBase.address)).toMatchObject({ status: 'arrived', arrival });
    expect(world.sent).not.toContain(later?.raw);
});

test('the amount that arrived is kept, unless it cannot be right', async () => {
    const arrival = 'B'.repeat(44);
    world.nearResults[arrival] = { final_execution_status: 'FINAL', status: { SuccessValue: '' } };
    const ends = async (amountOut: unknown) => {
        stored = {};
        world.state = null;
        await sendMove(onBase, await toNear());
        world.receipts[(await only(base, onBase.address)).hash] = 1;
        world.state = { status: 'SUCCESS', swapDetails: { nearTxHashes: [arrival], amountOut } };
        await followMoves();
        return only(base, onBase.address);
    };
    const { status, least, got } = await ends('1986252');
    expect([status, got]).toEqual(['arrived', '1986252']);
    // eslint-disable-next-line no-await-in-loop
    for (const wrong of [(BigInt(least) - 1n).toString(), '1.98', 1986252, undefined]) {
        // eslint-disable-next-line no-await-in-loop
        const move = await ends(wrong);
        expect([move.status, move.got]).toEqual(['arrived', undefined]);
    }
});

test('if the payment to the service fails, nothing left the account', async () => {
    await sendMove(onBase, await toNear());
    world.receipts[(await only(base, onBase.address)).hash] = 0;
    expect(await followMoves()).toBe(false);
    const move = await only(base, onBase.address);
    expect(move.status).toBe('failed');
    expect(move.later).toBeUndefined();
    expect(world.told).toHaveLength(0);
});

test('from Solana: one transaction opens the address, pays the service and the fee', async () => {
    const prepared = await prepareMove(solana, nearMainnet, onSolana.address, onNear.address, 2_000_000n);
    expect(prepared.coinFee).toBe(5000n + 5000n + 2_039_280n);
    await sendMove(onSolana, prepared);
    const move = await only(solana, onSolana.address);
    expect(move.later).toBeUndefined();
    const raw = Buffer.from(move.raw, 'base64');
    const transfers = [1_990_000n, 10_000n].map((amount) => {
        const data = Buffer.alloc(10);
        data[0] = 12;
        data.writeBigUInt64LE(amount, 1);
        data[9] = 6;
        return raw.indexOf(data);
    });
    expect(transfers.every((at) => at > 0) && transfers[0] < transfers[1]).toBe(true);
    [deposits['nep141:sol-5'], feeOnSolana].forEach((to) =>
        expect(raw.includes(Buffer.from(fromBase58(tokenAccountOf(to, solana.mint))))).toBe(true)
    );
    world.feeAccount = false;
    await expect(prepareMove(solana, nearMainnet, onSolana.address, onNear.address, 2_000_000n)).rejects.toThrow(
        'not open yet'
    );
});

test('from NEAR: one transaction registers the address, pays the service and the fee', async () => {
    const go = () => prepareMove(nearMainnet, base, onNear.address, onBase.address, 2_000_000n);
    const prepared = await go();
    expect(prepared.coinFee).toBe(55n * 10n ** 12n * 10n ** 9n + 1250000000000000000000n + 2n);
    await sendMove(onNear, prepared);
    const move = await only(nearMainnet, onNear.address);
    expect(move).toMatchObject({ nonce: 41, deposit: deposits['nep141:17208'] });
    expect(move.later).toBeUndefined();
    const raw = Buffer.from(move.raw, 'base64').toString('hex');
    const parts = [
        inHex('storage_deposit'),
        inHex(JSON.stringify({ receiver_id: move.deposit, amount: '1990000' })),
        inHex(JSON.stringify({ receiver_id: 'e'.repeat(64), amount: '10000' })),
    ].map((part) => raw.indexOf(part));
    expect(parts.every((at, i) => at > (parts[i - 1] ?? 0))).toBe(true);

    const arrival = `0x${'ab'.repeat(32)}`;
    world.nearResults[move.hash] = { final_execution_status: 'FINAL', status: { SuccessValue: '' } };
    world.receipts[arrival] = 1;
    world.state = { status: 'SUCCESS', swapDetails: { destinationChainTxHashes: [{ hash: arrival }] } };
    await followMoves();
    expect(await only(base, onBase.address)).toMatchObject({ status: 'arrived', arrival });

    world.registered = false;
    await expect(go()).rejects.toThrow('not open yet');
    world.registered = true;
    world.nearKey = false;
    await expect(go()).rejects.toThrow('needs a little NEAR');
    mockConfig.treasury = '';
    await expect(go()).rejects.toThrow('another network');
    expect([canMove(nearMainnet, base), canBuy(nearMainnet, solana)]).toEqual([false, false]);
    expect([canMove(base, nearMainnet), canBuy(base, nearMainnet)]).toEqual([true, true]);
});

test('the account that receives the fee on NEAR pays none, because NEAR refuses a transfer to oneself', async () => {
    mockConfig.treasury = onNear.address;
    const prepared = await prepareMove(nearMainnet, base, onNear.address, onBase.address, 2_000_000n);
    expect([prepared.amount, prepared.fee]).toEqual([2_000_000n, 0n]);
    await sendMove(onNear, prepared);
    const move = await only(nearMainnet, onNear.address);
    const raw = Buffer.from(move.raw, 'base64').toString('hex');
    expect(raw).toContain(inHex(JSON.stringify({ receiver_id: move.deposit, amount: '2000000' })));
    expect(raw.split(inHex('"receiver_id"'))).toHaveLength(2);
    // The same account pays the fee on the other networks as everyone else.
    expect((await toNear()).fee).toBe(10_000n);
});

test('a worse price than the owner saw, or an address that cannot be right, is never paid', async () => {
    const refused = async (change: (reply: any) => void, why: string) => {
        world.change = undefined;
        world.costs = 4000n;
        const prepared = await toNear();
        world.change = change;
        await expect(sendMove(onBase, prepared)).rejects.toThrow(why);
        expect(world.sent).toHaveLength(0);
        expect(await movesOf(base, onBase.address)).toHaveLength(0);
    };
    const set = (values: object) => (r: any) => Object.assign(r.quote, values);
    await refused(set({ minAmountOut: '1976000' }), 'went up');
    await refused(set({ depositAddress: onBase.address }), 'cannot use');
    await refused(set({ depositAddress: '6XDQAbEpEAxDkY64n7rfKkCvDuF58G3KLugqBxM3sKfX' }), 'cannot use');
    await refused(set({ depositAddress: undefined }), 'cannot use');
    await refused(set({ depositMemo: '123' }), 'cannot use');
    await refused(set({ deadline: new Date(Date.now() + 60000).toISOString() }), 'cannot use');
    await refused(set({ amountIn: '1' }), 'no price');
    await refused(set({ minAmountOut: '1990001' }), 'no price');
    // A small change between the two questions is within what the owner confirmed.
    world.change = undefined;
    const prepared = await toNear();
    world.costs = 7000n;
    await sendMove(onBase, prepared);
    expect(world.sent).toHaveLength(1);
});

test('without the service or the coin for the fee nothing starts', async () => {
    world.down = true;
    await expect(toNear()).rejects.toThrow('gave no price');
    world.down = false;
    world.coin = 1n;
    await expect(toNear()).rejects.toThrow('not enough ETH');
    world.usdc = 1_000_000n;
    await expect(toNear()).rejects.toThrow('not enough USDC');
});

describe('coins for network fees', () => {
    const buy = (source: UsdcNetwork, target: UsdcNetwork, amount = 1_000_000n) => {
        const on = { evm: onBase, solana: onSolana, near: onNear };
        return prepareMove(source, target, on[source.kind].address, on[target.kind].address, amount, true);
    };

    test('with real USDC on Base, Solana and NEAR, for each of them, and with 1 to 5 USDC', async () => {
        const real = [base, xdc, solana, nearMainnet];
        const routes = real.flatMap((a) => real.filter((b) => canBuy(a, b)).map((b) => `${a.coin}>${b.coin}`));
        expect(routes.join()).toBe('ETH>ETH,ETH>SOL,ETH>NEAR,SOL>ETH,SOL>SOL,SOL>NEAR,NEAR>ETH,NEAR>SOL,NEAR>NEAR');
        expect(canBuy(baseSepolia, nearTestnet) || canBuy(base, nearTestnet) || canBuy(baseSepolia, base)).toBe(false);
        await expect(buy(base, xdc)).rejects.toThrow('another network');
        await expect(buy(base, nearMainnet, 5_000_001n)).rejects.toThrow('use at most 5 USDC');
        await expect(buy(base, nearMainnet, 999_999n)).rejects.toThrow('smallest amount');
        expect(world.asked).toHaveLength(0);
    });

    // The value is rounded down.
    test('the owner sees the coin and its value, and it goes to the own account', async () => {
        const prepared = await buy(base, nearMainnet);
        const out = (991_000n * 388n * 10n ** 21n) / 1_000_000n;
        expect(prepared).toMatchObject({ buys: true, fee: 5000n, least: (out * 98n) / 100n, worth: 971_179n });
        expect(prepared.fee + prepared.delivery + (prepared.worth as bigint)).toBe(1_000_000n);
        await sendMove(onBase, prepared);
        expect(world.asked.map((r) => [r.dry, r.destinationAsset, r.recipient, r.slippageTolerance])).toEqual([
            [true, 'nep141:wrap.near', onNear.address, 200],
            [false, 'nep141:wrap.near', onNear.address, 100],
        ]);
        const sent = await only(base, onBase.address);
        expect(sent).toMatchObject({ buys: true, least: prepared.least.toString(), target: nearMainnet.id });
        expect(await only(nearMainnet, onNear.address)).toEqual(sent);
        const hash = 'D'.repeat(44);
        world.receipts[sent.hash] = 1;
        world.nearResults[hash] = { final_execution_status: 'FINAL', status: { SuccessValue: '' } };
        world.state = { status: 'SUCCESS', swapDetails: { destinationChainTxHashes: [{ hash }] } };
        await followMoves();
        expect(await only(base, onBase.address)).toMatchObject({ status: 'arrived', arrival: hash });
        expect(world.sent).toContain(sent.later?.raw);
    });

    test('also for the same network, as one line', async () => {
        await sendMove(onSolana, await buy(solana, solana));
        const move = await only(solana, onSolana.address);
        expect(move).toMatchObject({ buys: true, source: solana.id, target: solana.id, to: onSolana.address });
        expect(world.asked[1]).toMatchObject({ recipient: onSolana.address, refundTo: onSolana.address });
    });

    test('a bad price is refused, before and after the owner looked', async () => {
        world.change = (r) => Object.assign(r.quote, { amountOutUsd: '0.9' });
        await expect(buy(base, solana)).rejects.toThrow('price is bad');
        world.change = (r) => Object.assign(r.quote, { amountOutUsd: '3' });
        await expect(buy(base, solana)).rejects.toThrow('no price');
        world.change = (r) => Object.assign(r.quote, { amountOutUsd: 'x' });
        await expect(buy(base, solana)).rejects.toThrow('no price');
        world.change = undefined;
        const prepared = await buy(base, solana);
        world.coins = { ...world.coins, 'nep141:sol.omft.near': 167n * 10n ** 5n };
        await expect(sendMove(onBase, prepared)).rejects.toThrow('went up');
        expect(world.sent).toHaveLength(0);
        world.coins = { ...world.coins, 'nep141:sol.omft.near': 17n * 10n ** 6n };
        await sendMove(onBase, prepared);
        expect(world.sent).toHaveLength(1);
    });
});

describe('swaps', () => {
    const on = { evm: onBase, solana: onSolana, near: onNear };
    const swapped = (network: UsdcNetwork) => swapOf(network) as UsdcNetwork;
    const swap = (source: UsdcNetwork, amount: bigint) =>
        prepareMove(source, swapped(source), on[source.kind].address, on[source.kind].address, amount);
    const [onBaseBitcoin, onSolanaTether] = [base, solana].map(swapped);
    const onNearTether = withToken(nearMainnet, knownTokens(nearMainnet)[0]);

    test('one token on Base and Solana, and back to USDC, on NEAR only back, and with real money only', async () => {
        expect([onBaseBitcoin, onSolanaTether, onNearTether].map((n) => n.token?.symbol)).toEqual([
            'cbBTC',
            'USDT',
            'USDT',
        ]);
        expect([onBaseBitcoin, onSolanaTether, onNearTether].map(swapOf)).toEqual([base, solana, nearMainnet]);
        expect([xdc, baseSepolia, solanaDevnet, nearTestnet, nearMainnet].map(swapOf)).toEqual(
            Array(5).fill(undefined)
        );
        const other = { contract: `0x${'5'.repeat(40)}`, symbol: 'cbBTC', name: 'cbBTC', decimals: 8 };
        const copy = withToken(base, other);
        expect(swapOf(copy)).toBeUndefined();
        const wrong: [UsdcNetwork, UsdcNetwork][] = [
            [copy, base],
            [base, copy],
            [onBaseBitcoin, solana],
            [base, onSolanaTether],
            [onBaseBitcoin, onBaseBitcoin],
        ];
        await Promise.all(
            wrong.map(([a, b]) =>
                expect(prepareMove(a, b, on[a.kind].address, on[b.kind].address, 2_000_000n)).rejects.toThrow(
                    'another network'
                )
            )
        );
        await expect(prepareMove(onBaseBitcoin, base, onBase.address, onBase.address, 4000n, true)).rejects.toThrow(
            'another network'
        );
        expect(world.asked).toHaveLength(0);
    });

    test('USDC for cbBTC: the owner sees the least and its value, and each page shows its side', async () => {
        const prepared = await swap(base, 2_000_000n);
        const out = ((1_990_000n - 4000n) * 2000n) / 1_000_000n;
        expect(prepared).toMatchObject({ swaps: true, fee: 10_000n, least: (out * 98n) / 100n });
        expect(prepared.fee + prepared.delivery + (prepared.worth as bigint)).toBe(2_000_000n);
        await sendMove(onBase, prepared);
        expect(world.asked.map((r) => [r.dry, r.destinationAsset, r.slippageTolerance])).toEqual([
            [true, bitcoinOnBase, 200],
            [false, bitcoinOnBase, 100],
        ]);
        expect(world.asked[1]).toMatchObject({ recipient: onBase.address, refundTo: onBase.address });
        const sent = await only(base, onBase.address);
        expect(sent).toMatchObject({ source: base.id, target: base.id, gets: { symbol: 'cbBTC', decimals: 8 } });
        expect(sent.sells).toBeUndefined();
        expect(await only(onBaseBitcoin, onBase.address)).toEqual(sent);
        expect(
            await movesOf(withToken(base, { ...onBaseBitcoin.token!, contract: base.usdc.contract }), onBase.address)
        ).toHaveLength(0);
        const arrival = `0x${'ab'.repeat(32)}`;
        world.receipts[sent.hash] = 1;
        world.receipts[arrival] = 1;
        world.state = {
            status: 'SUCCESS',
            swapDetails: { destinationChainTxHashes: [{ hash: arrival }], amountOut: '3970' },
        };
        await followMoves();
        expect(await only(base, onBase.address)).toMatchObject({ status: 'arrived', arrival, got: '3970' });
        expect(world.sent).toContain(sent.later?.raw);
    });

    test('cbBTC for USDC: the token leaves, also as the fee, and its value has to be 1 to 20 USDC', async () => {
        // 1,000 of its smallest unit are worth half a dollar here.
        const prepared = await swap(onBaseBitcoin, 4000n);
        expect(prepared).toMatchObject({
            swaps: true,
            amount: 4000n,
            fee: 20n,
            least: ((1_990_000n - 4000n) * 98n) / 100n,
        });
        await sendMove(onBase, prepared);
        const contract = onBaseBitcoin.token!.contract.slice(2).toLowerCase();
        const sent = await only(onBaseBitcoin, onBase.address);
        expect(sent).toMatchObject({ sells: { symbol: 'cbBTC' } });
        expect(sent.gets).toBeUndefined();
        expect(sent.raw).toContain(contract);
        expect(sent.raw).toContain(word((3980).toString(16)));
        expect(sent.later?.raw).toContain(contract);
        expect(sent.later?.raw).toContain(feeOnBase);
        expect(await only(base, onBase.address)).toEqual(sent);
        // USDC cannot be sent before, because both use the same numbers.
        const sign = async () => ({ raw: '0x', hash: '0x', nonce: 1 });
        const transfer = { to: `0x${'1'.repeat(40)}`, amount: 1n, fee: 1n, sign };
        await expect(sendTransfer(base, onBase, transfer)).rejects.toThrow('last transfer');
        await expect(swap(onBaseBitcoin, 1900n)).rejects.toThrow('worth 1 USDC');
        await expect(swap(onBaseBitcoin, 0n)).rejects.toThrow('worth 1 USDC');
        await expect(swap(onBaseBitcoin, 41_000n)).rejects.toThrow('at most 20 USDC worth');
    });

    test('USDC and USDT: a dollar each, whatever the service says', async () => {
        world.change = (r) => Object.assign(r.quote, { amountOutUsd: '99', amountInUsd: '0.1' });
        const prepared = await swap(solana, 2_000_000n);
        expect(prepared).toMatchObject({ fee: 10_000n, least: (1_986_000n * 995n) / 1000n });
        expect(prepared.worth).toBe(prepared.least);
        expect(world.asked[0].slippageTolerance).toBe(50);
        world.change = undefined;
        world.costs = 200_000n;
        await expect(swap(solana, 1_000_000n)).rejects.toThrow('more than a tenth');
        world.costs = -400_000n;
        await expect(swap(solana, 1_000_000n)).rejects.toThrow('no price');
        world.costs = 4000n;
        await expect(swap(onSolanaTether, 20_000_001n)).rejects.toThrow('at most 20 USDT');
        await expect(swap(onSolanaTether, 999_999n)).rejects.toThrow('1 USDT');
        world.usdc = 1n;
        await expect(swap(onSolanaTether, 2_000_000n)).rejects.toThrow('not enough USDT');
    });

    test('USDT on Solana: the fee is in the same transaction, and there is none without an account for it', async () => {
        const inside = (raw: string, amount: bigint) => {
            const bytes = Buffer.alloc(8);
            bytes.writeBigUInt64LE(amount);
            return Buffer.from(raw, 'base64').includes(bytes);
        };
        await sendMove(onSolana, await swap(onSolanaTether, 2_000_000n));
        const paid = await only(onSolanaTether, onSolana.address);
        expect([inside(paid.raw, 1_990_000n), inside(paid.raw, 10_000n)]).toEqual([true, true]);
        expect(Buffer.from(paid.raw, 'base64').includes(Buffer.from(fromBase58(tether)))).toBe(true);
        world.feeAccountForToken = false;
        stored = {};
        const free = await swap(onSolanaTether, 2_000_000n);
        expect(free.fee).toBe(0n);
        await sendMove(onSolana, free);
        expect(inside((await only(onSolanaTether, onSolana.address)).raw, 2_000_000n)).toBe(true);
        expect(world.asked.at(-1)).toMatchObject({ amount: '2000000', refundTo: onSolana.address });
        // USDC always takes the fee.
        world.feeAccount = false;
        await expect(swap(solana, 2_000_000n)).rejects.toThrow('not open yet');
    });

    test('USDT on NEAR goes through its own contract', async () => {
        const prepared = await swap(onNearTether, 2_000_000n);
        expect(prepared.fee).toBe(10_000n);
        await sendMove(onNear, prepared);
        const text = Buffer.from((await only(onNearTether, onNear.address)).raw, 'base64').toString('latin1');
        expect(text).toContain('usdt.tether-token.near');
        expect(text).toContain('"amount":"1990000"');
        expect(text).toContain('"amount":"10000"');
        world.registered = false;
        stored = {};
        expect((await swap(onNearTether, 2_000_000n)).fee).toBe(0n);
    });
});
