/**
 * @jest-environment node
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import {
    base,
    baseSepolia,
    canClaim,
    canMove,
    coinShort,
    deriveAccount,
    followMoves,
    largestMove,
    Move,
    movesOf,
    nearTestnet,
    prepareClaim,
    prepareMove,
    prepareTransfer,
    sendClaim,
    sendMove,
    sendTransfer,
    solana,
    solanaDevnet,
    UsdcNetwork,
    usdcNetworkOf,
    xdc,
    xdcApothem,
} from '../src/shared/usdc';
import { burnCall } from '../src/shared/usdc/bridge';
import { claimCall } from '../src/shared/usdc/claim';
import { fromHex } from '../src/shared/evm/signing';
import { burnMessage, fromBase58, solanaPublicKey, tokenAccountOf } from '../src/shared/solana/wire';
// Made with viem, @solana/web3.js and @solana/spl-token from the layout of Circle's contracts.
import vectors from './bridgeVectors.json';
import evmVectors from './evmVectors.json';
import solanaVectors from './solanaVectors.json';

const owner = deriveAccount(baseSepolia, evmVectors.seed);
const solanaOwner = deriveAccount(solanaDevnet, solanaVectors.seed);
const messenger = '8fe6b999dc680ccfdd5bf7eb0974218be2542daa';
const treasury = '4147d8ac1c5d193cae1956fa5cd199cb0ab33bdf';
const plainHook = `0x${Buffer.from('cctp-forward').toString('hex').padEnd(64, '0')}`;
const word = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
const hex = (n: bigint | number) => `0x${n.toString(16)}`;
const arrival = `0x${'ab'.repeat(32)}`;

const chain = {
    usdc: 20_000_000n,
    coin: 10n ** 16n,
    nonce: 7,
    sent: [] as string[],
    receipts: {} as Record<string, number>,
    price: [] as any,
    priceAsked: [] as string[],
    messages: undefined as any,
    solanaAccounts: {} as Record<string, unknown>,
    solanaStatus: {} as Record<string, unknown>,
    down: '',
    usedNonce: 0,
    asked: [] as string[],
    real: false,
};
let stored: Record<string, any> = {};
const alarms = jest.fn();

const treasuries = {
    test: 'ApeG5MxqtV4mnVUojSCB7Y3QakgkeP22ZZ2bovXvoTcm',
    real: 'ChivxhrvVrqw1gYTvY9H6FvQLb53ScCYow4EuZtHyW9F',
};
const tokenAccount = (of: string, amount: bigint, mint = solanaDevnet.mint) => {
    const data = Buffer.alloc(165);
    data.set(fromBase58(mint), 0);
    data.set(fromBase58(of), 32);
    data.writeBigUInt64LE(amount, 64);
    data[108] = 1;
    return {
        owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        lamports: 2039280,
        data: [data.toString('base64'), 'base64'],
    };
};
const holdOnSolana = (amount: bigint, lamports = 10_000_000) => {
    chain.solanaAccounts = {
        [tokenAccountOf(solanaOwner.address, solanaDevnet.mint)]: tokenAccount(solanaOwner.address, amount),
        ...Object.fromEntries(
            [
                [treasuries.test, solanaDevnet.mint],
                [treasuries.real, solana.mint],
            ].map(([to, mint]) => [tokenAccountOf(to, mint), tokenAccount(to, 0n, mint)])
        ),
        [solanaOwner.address]: { owner: '1'.repeat(32), lamports, data: ['', 'base64'] },
    };
};

function answer(url: string, method: string, params: any[]): unknown {
    switch (method) {
        case 'eth_chainId':
            if (chain.real) return hex(url.includes('base') ? 8453 : 50);
            return hex(url.includes('apothem') ? 51 : 84532);
        case 'eth_call':
            if (params[0].data.startsWith('0xfeb61724')) return hex(chain.usedNonce);
            return hex(params[0].data.startsWith('0x70a08231') ? chain.usdc : 1000);
        case 'eth_blockNumber':
            return hex(1000);
        case 'eth_getBalance':
            return hex(chain.coin);
        case 'eth_getTransactionCount':
            return hex(chain.nonce);
        case 'eth_maxPriorityFeePerGas':
            return hex(1_000_000);
        case 'eth_getBlockByNumber':
            return { baseFeePerGas: hex(5_000_000) };
        case 'eth_estimateGas':
            return hex(50_000);
        case 'eth_sendRawTransaction':
        case 'sendTransaction':
            chain.sent.push(params[0]);
            return '0x1';
        case 'eth_getTransactionReceipt':
            return params[0] in chain.receipts ? { status: hex(chain.receipts[params[0]]) } : null;
        case 'getGenesisHash':
            return 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
        case 'getMultipleAccounts':
            return { value: params[0].map((a: string) => chain.solanaAccounts[a] ?? null) };
        case 'getMinimumBalanceForRentExemption':
            expect(params).toEqual([460]);
            return 1_514_100;
        case 'getLatestBlockhash':
            return { value: { blockhash: solanaVectors.blockhash, lastValidBlockHeight: 900 } };
        case 'getEpochInfo':
            return { absoluteSlot: 100, blockHeight: 800 };
        case 'getSignatureStatuses':
            return { context: { slot: 100 }, value: [chain.solanaStatus[params[0][0]] ?? null] };
        default:
            throw new Error(method);
    }
}

beforeEach(() => {
    Object.assign(chain, {
        usdc: 20_000_000n,
        coin: 10n ** 16n,
        nonce: 7,
        sent: [],
        receipts: {},
        price: [
            { finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 56000, med: 57000, high: 58000 } },
            { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 1, med: 1, high: 1 } },
        ],
        priceAsked: [],
        messages: undefined,
        solanaStatus: {},
        down: '',
        usedNonce: 0,
        asked: [],
        real: false,
    });
    holdOnSolana(20_000_000n);
    stored = {};
    alarms.mockClear();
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
        alarms: { create: alarms },
        storage: {
            local: {
                get: async () => JSON.parse(JSON.stringify(stored)),
                set: async (value: object) => Object.assign(stored, JSON.parse(JSON.stringify(value))),
            },
        },
    };
    globalThis.fetch = jest.fn(async (input, init) => {
        const url = String(input);
        if (url.startsWith('https://iris-api')) {
            // Test money never meets the service for real money.
            const service = chain.real ? 'https://iris-api.circle.com/v2/' : 'https://iris-api-sandbox.circle.com/v2/';
            expect(url.startsWith(service)).toBe(true);
            if (init?.method === 'POST') chain.asked.push(url.slice(service.length));
            if (chain.down === 'circle') throw new Error('offline');
            if (url.includes('/fees/')) {
                chain.priceAsked.push(url.split('/fees/')[1]);
                return { ok: true, json: async () => chain.price } as Response;
            }
            return { ok: !!chain.messages, json: async () => ({ messages: chain.messages }) } as Response;
        }
        const { method, params } = JSON.parse(String(init?.body));
        return { json: async () => ({ result: answer(url, method, params) }) } as Response;
    });
});

const toXdc = (amount = 5_000_000n) => prepareMove(baseSepolia, xdcApothem, owner.address, owner.address, amount);
const only = async (network: UsdcNetwork = baseSepolia, address = owner.address): Promise<Move> => {
    const list = await movesOf(network, address);
    expect(list).toHaveLength(1);
    return list[0];
};

test('the calls are the same as with the usual libraries', () => {
    const call = (domain: number, recipient: string, hook: string) =>
        burnCall({
            amount: 4975000n,
            domain,
            recipient,
            token: baseSepolia.usdc.contract,
            maxFee: 70000n,
            hook,
        });
    const ata = `0x${solanaPublicKey(solanaVectors.tokenAccounts[0])}`;
    expect(call(18, word(owner.address), plainHook)).toBe(vectors.toXdc);
    expect(call(5, ata, plainHook)).toBe(vectors.toSolana);
    const opening = `0x${Buffer.from('cctp-forward').toString('hex').padEnd(56, '0')}0000002101${solanaPublicKey(
        solanaVectors.accounts[0]
    )}`;
    expect(call(5, ata, opening)).toBe(vectors.opens);
    const message = burnMessage({
        from: solanaVectors.accounts[0],
        mint: solanaDevnet.mint,
        decimals: 6,
        blockhash: solanaVectors.blockhash,
        units: 120000,
        microLamportsPerUnit: 50000n,
        amount: 4975000n,
        maxFee: 70000n,
        domain: 6,
        recipient: fromHex(word(owner.address)),
        finality: 1000,
        hook: fromHex(plainHook),
        event: solanaVectors.accounts[1],
        fee: { to: solanaVectors.accounts[2], amount: 25000n },
    });
    expect(Buffer.from(message).toString('hex')).toBe(vectors.solana);
});

test('test money and real money never meet, and NEAR has no moves with test money', async () => {
    const list = [baseSepolia, xdcApothem, solanaDevnet, nearTestnet, base, xdc, solana];
    const pairs = list.flatMap((a) => list.filter((b) => canMove(a, b)).map((b) => `${a.name} > ${b.name}`));
    expect(pairs).toEqual([
        'Base Sepolia > XDC Apothem',
        'Base Sepolia > Solana Devnet',
        'XDC Apothem > Base Sepolia',
        'XDC Apothem > Solana Devnet',
        'Solana Devnet > Base Sepolia',
        'Solana Devnet > XDC Apothem',
        'Base > XDC Network',
        'Base > Solana',
        'XDC Network > Base',
        'XDC Network > Solana',
        'Solana > Base',
        'Solana > XDC Network',
    ]);
    await expect(prepareMove(baseSepolia, xdc, owner.address, owner.address, 5_000_000n)).rejects.toThrow('another');
    await expect(prepareMove(baseSepolia, nearTestnet, owner.address, 'a', 5_000_000n)).rejects.toThrow('another');
    expect(fetch).not.toHaveBeenCalled();
    expect(list.every((n) => usdcNetworkOf(n.id) === n)).toBe(true);
    expect([baseSepolia, base, xdc, solana].map((n) => largestMove(n, n.test ? xdcApothem : xdc))).toEqual([
        undefined,
        100n,
        100n,
        100n,
    ]);
    expect([base, xdc, baseSepolia, solana].map(canClaim)).toEqual([true, true, true, false]);
});

test('real money: its own contracts, its own fee account, and at most 100 USDC', async () => {
    chain.real = true;
    chain.usdc = 200_000_000n;
    const real = (amount: bigint) => prepareMove(base, xdc, owner.address, owner.address, amount);
    await expect(real(100_000_001n)).rejects.toThrow('at most 100 USDC');
    const prepared = await real(100_000_000n);
    expect(prepared.fee).toBe(500_000n);
    await sendMove(owner, prepared);
    const move = await only(base);
    const circle = '28b5a0e9c621a5badaa536219b3a228c8168cf5d';
    expect(move.first).toContain(`095ea7b3${circle.padStart(64, '0')}${(99_500_000).toString(16).padStart(64, '0')}`);
    expect(move.raw).toContain(circle);
    expect(move.raw).toContain(base.usdc.contract.slice(2).toLowerCase());
    expect(move.later?.raw).toContain(`a9059cbb${'9b99703ec8af274074b69c8350e8a397498f6222'.padStart(64, '0')}`);
    expect([move.first, move.raw, move.later?.raw].join()).not.toContain(messenger);
    expect([move.first, move.raw, move.later?.raw].join()).not.toContain(treasury);
});

test('a move from Solana waits until the account for the fee is open', async () => {
    delete chain.solanaAccounts[tokenAccountOf(treasuries.test, solanaDevnet.mint)];
    await expect(
        prepareMove(solanaDevnet, baseSepolia, solanaOwner.address, owner.address, 5_000_000n)
    ).rejects.toThrow('Moves from Solana Devnet are not open yet.');
});

test('the coin for fees is short, and never more than there is', () => {
    const eth = (wei: bigint) => coinShort(base, wei);
    expect([0n, 1n, 498_757_000_000_000n, 30_000_000_000_000_000n, 999_999_999_999_999_999n].map(eth)).toEqual([
        '0.00',
        '<0.00000001',
        '0.0004987',
        '0.03',
        '0.9999',
    ]);
    expect([1_000_000_000_000_000_000n, 21_049_900_000_000_000_000n].map(eth)).toEqual(['1.00', '21.04']);
    expect([30_000_000n, 500_000_000n, 5_000n].map((n) => coinShort(solana, n))).toEqual(['0.03', '0.50', '0.000005']);
});

test('the parts add up to what leaves the account', async () => {
    const move = await toXdc();
    expect(move.fee).toBe(25_000n);
    // 1.3 hundredths of a percent of 4.975 USDC, rounded up, and the delivery with 3% to spare.
    expect(move.delivery).toBe(58_710n + 647n);
    expect(move.least + move.delivery + move.fee).toBe(move.amount);
    expect(chain.priceAsked).toEqual(['6/18?forward=true']);
    expect(chain.sent).toEqual([]);
});

test('a move that cannot work is refused before the owner confirms', async () => {
    await expect(toXdc(999_999n)).rejects.toThrow('smallest amount');
    await expect(toXdc(20_000_001n)).rejects.toThrow('not enough USDC');
    chain.coin = 0n;
    await expect(toXdc()).rejects.toThrow('a little ETH');
    chain.coin = 1000n;
    await expect(toXdc()).rejects.toThrow('not enough ETH');
    chain.coin = 10n ** 16n;
    await expect(prepareMove(baseSepolia, solanaDevnet, owner.address, owner.address, 5_000_000n)).rejects.toThrow(
        'valid address'
    );
    await expect(prepareMove(baseSepolia, xdcApothem, owner.address, solanaOwner.address, 5_000_000n)).rejects.toThrow(
        'valid address'
    );
    await expect(prepareMove(baseSepolia, baseSepolia, owner.address, owner.address, 5_000_000n)).rejects.toThrow(
        'another network'
    );
});

test('a price that cannot be right is refused', async () => {
    const [good] = chain.price;
    const wrong = [
        undefined,
        [],
        [{ ...good, finalityThreshold: 2000 }],
        [{ ...good, minimumFee: 101 }],
        [{ ...good, minimumFee: '1' }].map((p) => ({ ...p, minimumFee: NaN })),
        [{ ...good, forwardFee: undefined }],
        [{ ...good, forwardFee: { med: -1 } }],
        [{ ...good, forwardFee: { med: 1.5 } }],
    ];
    // eslint-disable-next-line no-restricted-syntax
    for (const price of wrong) {
        chain.price = price;
        // eslint-disable-next-line no-await-in-loop
        await expect(toXdc()).rejects.toThrow('no price');
    }
    chain.price = [{ ...good, forwardFee: { med: 3_000_000 } }];
    await expect(toXdc()).rejects.toThrow('more than half');
    chain.down = 'circle';
    await expect(toXdc()).rejects.toThrow('no price');
});

test('from Base: the fee is sent only after the USDC left, and the network confirms the arrival', async () => {
    await sendMove(owner, await toXdc());
    expect(alarms).toHaveBeenCalledWith('usdc-moves', { periodInMinutes: 1 });
    // Permission for exactly the amount, then the move. Not the fee.
    expect(chain.sent).toHaveLength(2);
    const burn = (4_975_000).toString(16);
    expect(chain.sent[0]).toContain(`095ea7b3${messenger.padStart(64, '0')}${burn.padStart(64, '0')}`);
    expect(chain.sent[1]).toContain(messenger);
    expect(chain.sent[1]).toContain(owner.address.slice(2).toLowerCase().padStart(64, '0'));
    expect(chain.sent.some((raw) => raw.includes(treasury))).toBe(false);

    let move = await only();
    expect(move).toMatchObject({ status: 'sent', nonce: 8, later: { nonce: 9, status: 'sent' } });
    // While it is open, both transactions are sent again, and still no fee.
    chain.sent = [];
    expect(await followMoves()).toBe(true);
    expect(chain.sent).toEqual([move.first, move.raw]);

    chain.sent = [];
    chain.receipts[move.hash] = 1;
    expect(await followMoves()).toBe(true);
    expect((await only()).status).toBe('delivering');
    await followMoves();
    // The permission can be sent again at any time. It counts only once. The move itself is not sent again.
    expect(new Set(chain.sent)).toEqual(new Set([move.first, move.later?.raw]));
    expect(move.later?.raw).toContain(`a9059cbb${treasury.padStart(64, '0')}${(25000).toString(16).padStart(64, '0')}`);

    // Circle's word alone is not enough.
    chain.messages = [{ forwardTxHash: arrival }];
    await followMoves();
    expect((await only()).status).toBe('delivering');
    chain.receipts[arrival] = 1;
    chain.receipts[move.later?.hash as string] = 1;
    expect(await followMoves()).toBe(false);
    move = await only();
    expect(move).toMatchObject({ status: 'arrived', arrival, later: { status: 'done' } });
    expect(await only(xdcApothem)).toEqual(move);
});

test('if the move fails, nothing left the account and there is no fee', async () => {
    await sendMove(owner, await toXdc());
    chain.receipts[(await only()).hash] = 0;
    chain.sent = [];
    expect(await followMoves()).toBe(false);
    expect(await only()).toMatchObject({ status: 'failed' });
    expect((await only()).later).toBeUndefined();
    expect(chain.sent.some((raw) => raw.includes(treasury))).toBe(false);
});

test('one thing at a time leaves an account', async () => {
    const [move, transfer] = [
        await toXdc(),
        await prepareTransfer(baseSepolia, owner.address, evmVectors.addresses[7], 1_000_000n),
    ];
    await sendMove(owner, move);
    await expect(sendMove(owner, move)).rejects.toThrow('Wait until');
    await expect(sendTransfer(baseSepolia, owner, transfer)).rejects.toThrow('Wait until');
    // The fee still needs its number after the USDC left.
    chain.receipts[(await only()).hash] = 1;
    await followMoves();
    await expect(sendTransfer(baseSepolia, owner, transfer)).rejects.toThrow('Wait until');
    chain.receipts[(await only()).later?.hash as string] = 1;
    await followMoves();
    await sendTransfer(baseSepolia, owner, transfer);
    await expect(sendMove(owner, move)).rejects.toThrow('Wait until');
});

test('a higher price after the check is never paid', async () => {
    const move = await toXdc();
    chain.price[0].forwardFee = { med: 58_711 };
    await expect(sendMove(owner, move)).rejects.toThrow('went up');
    expect(chain.sent).toEqual([]);
    expect(await movesOf(baseSepolia, owner.address)).toEqual([]);
    await expect(sendMove({ ...owner, address: evmVectors.addresses[1] }, move)).rejects.toThrow('cannot sign');
});

test('a small change of the price is within what the owner confirmed', async () => {
    const move = await toXdc();
    chain.price[0].forwardFee = { med: 58_710 };
    await sendMove(owner, move);
    expect((await only()).delivery).toBe('59357');
});

test('to Solana: it goes to the USDC account of the owner, which Circle opens if needed', async () => {
    const prepare = () => prepareMove(baseSepolia, solanaDevnet, owner.address, solanaOwner.address, 5_000_000n);
    const key = solanaPublicKey(solanaOwner.address);
    const held = solanaPublicKey(tokenAccountOf(solanaOwner.address, solanaDevnet.mint));
    await sendMove(owner, await prepare());
    expect(chain.priceAsked[0]).toBe('6/5?forward=true');
    expect(chain.sent[1]).toContain(held);
    expect(chain.sent[1]).not.toContain(key);

    stored = {};
    chain.solanaAccounts = {};
    chain.priceAsked = [];
    chain.sent = [];
    await sendMove(owner, await prepare());
    expect(new Set(chain.priceAsked)).toEqual(new Set(['6/5?forward=true&includeRecipientSetup=true']));
    expect(chain.sent[1]).toContain(held);
    expect(chain.sent[1]).toContain(`0000002101${key}`);

    const move = await only();
    const signature = '5'.repeat(88);
    chain.receipts[move.hash] = 1;
    chain.messages = [{ forwardTxHash: signature }];
    chain.solanaStatus[signature] = { err: null, confirmationStatus: 'processed' };
    await followMoves();
    expect((await only()).status).toBe('delivering');
    chain.solanaStatus[signature] = { err: null, confirmationStatus: 'confirmed' };
    await followMoves();
    expect(await only(solanaDevnet, solanaOwner.address)).toMatchObject({ status: 'arrived', arrival: signature });
});

test('from Solana: the fee is part of the same transaction', async () => {
    const prepare = () => prepareMove(solanaDevnet, baseSepolia, solanaOwner.address, owner.address, 5_000_000n);
    const prepared = await prepare();
    // Two signatures, the work, and the account for the message.
    expect(prepared.coinFee).toBe(10_000n + 6_000n + 1_514_100n);
    await sendMove(solanaOwner, prepared);
    const move = await only(solanaDevnet, solanaOwner.address);
    expect(move.later).toBeUndefined();
    const raw = Buffer.from(move.raw, 'base64');
    expect(raw[0]).toBe(2);
    expect(raw.subarray(1, 65).some((b) => b)).toBe(true);
    expect(raw.subarray(65, 129).some((b) => b)).toBe(true);
    expect(raw.length).toBeLessThanOrEqual(1232);
    chain.solanaStatus[move.hash] = { err: null, confirmationStatus: 'finalized' };
    expect(await followMoves()).toBe(true);
    expect((await only(solanaDevnet, solanaOwner.address)).status).toBe('delivering');

    holdOnSolana(20_000_000n, 1_530_100);
    await expect(prepare()).rejects.toThrow('not enough SOL');
});

test('without a connection a move stays as it was', async () => {
    await sendMove(owner, await toXdc());
    const before = await only();
    chain.receipts[before.hash] = 1;
    chain.down = 'circle';
    expect(await followMoves()).toBe(true);
    expect((await only()).status).toBe('delivering');
    (globalThis.fetch as jest.Mock).mockRejectedValue(new Error('offline'));
    expect(await followMoves()).toBe(true);
    expect((await only()).status).toBe('delivering');
});

describe('the owner delivers what Circle did not', () => {
    // A real answer of Circle for a move from Base Sepolia to XDC Apothem, with the recipient replaced.
    const message = (change: Record<number, string> = {}) =>
        Object.entries({ 184: word(owner.address).slice(2), 344: '0'.repeat(64), ...change }).reduce(
            (all, [at, value]) =>
                all.slice(0, 2 + Number(at) * 2) + value + all.slice(2 + Number(at) * 2 + value.length),
            vectors.message
        );
    const number = (n: bigint) => n.toString(16).padStart(64, '0');
    const answerOf = (change?: Record<number, string>) => [
        { status: 'complete', message: message(change), attestation: vectors.attestation, forwardTxHash: null },
    ];
    beforeEach(async () => {
        await sendMove(owner, await toXdc());
        const move = await only();
        chain.receipts[move.hash] = 1;
        chain.receipts[move.later?.hash as string] = 1;
        await followMoves();
        chain.sent = [];
        chain.messages = answerOf();
    });

    test('the call is the same as with the usual library', () => {
        expect(claimCall(vectors.message, vectors.attestation)).toBe(vectors.claim);
    });

    test('it arrives once, and only from the account it belongs to', async () => {
        const move = await only();
        const prepared = await prepareClaim(move);
        // The fee that Circle really took is less than what the owner confirmed.
        expect(prepared.amount).toBe(4_975_000n - 56_003n);
        expect(prepared.amount).toBeGreaterThanOrEqual(BigInt(move.least));
        const other = { ...owner, address: evmVectors.addresses[1] };
        await expect(sendClaim(other, move, prepared)).rejects.toThrow('cannot sign');
        await sendClaim(owner, move, prepared);
        const { claim } = await only();
        expect(chain.sent).toEqual([claim?.raw]);
        expect(claim?.raw).toContain('e737e5cebeeba77efe34d4aa090756590b1ce275');
        expect(claim?.raw).toContain(claimCall(message(), vectors.attestation).slice(2));
        // Nothing else can use its number.
        await expect(sendClaim(owner, move, prepared)).rejects.toThrow('Wait until');
        const back = () => prepareMove(xdcApothem, baseSepolia, owner.address, owner.address, 5_000_000n);
        await expect(sendMove(owner, await back())).rejects.toThrow('Wait until');
        const transfer = await prepareTransfer(xdcApothem, owner.address, evmVectors.addresses[7], 1_000_000n);
        await expect(sendTransfer(xdcApothem, owner, transfer)).rejects.toThrow('Wait until');

        chain.receipts[claim?.hash as string] = 1;
        expect(await followMoves()).toBe(false);
        expect(await only()).toMatchObject({ status: 'arrived', arrival: claim?.hash, claim: { status: 'done' } });
        await expect(prepareClaim(await only())).rejects.toThrow('cannot be delivered');
        await expect(sendClaim(owner, move, prepared)).rejects.toThrow('already arrived');
    });

    test('if Circle is faster, its delivery counts', async () => {
        const move = await only();
        await sendClaim(owner, move, await prepareClaim(move));
        chain.receipts[(await only()).claim?.hash as string] = 0;
        chain.receipts[arrival] = 1;
        chain.messages = [{ ...answerOf()[0], forwardTxHash: `0x${'00'.repeat(32)}`, destinationMintTxHash: arrival }];
        expect(await followMoves()).toBe(false);
        expect(await only()).toMatchObject({ status: 'arrived', arrival, claim: { status: 'failed' } });
    });

    test('what does not belong to this move is refused', async () => {
        const move = await only();
        const wrong: Record<number, string>[] = [
            { 4: '00000012' },
            { 8: '00000006' },
            { 76: number(1n) },
            { 184: word(evmVectors.addresses[1]).slice(2) },
            { 216: number(1n) },
            { 312: number(BigInt(move.delivery) + 1n) },
        ];
        // eslint-disable-next-line no-restricted-syntax
        for (const change of wrong) {
            chain.messages = answerOf(change);
            // eslint-disable-next-line no-await-in-loop
            await expect(prepareClaim(move)).rejects.toThrow('another move');
        }
        chain.messages = [{ ...answerOf()[0], attestation: 'PENDING' }];
        await expect(prepareClaim(move)).rejects.toThrow('not confirmed');
        chain.messages = [{ ...answerOf()[0], status: 'pending_confirmations' }];
        await expect(prepareClaim(move)).rejects.toThrow('not confirmed');
        chain.down = 'circle';
        await expect(prepareClaim(move)).rejects.toThrow('not confirmed');
        expect(chain.sent).toEqual([]);
    });

    test('an old confirmation is renewed, and one that was used is not used again', async () => {
        const move = await only();
        chain.messages = answerOf({ 344: number(1000n) });
        await expect(prepareClaim(move)).rejects.toThrow('confirm this again');
        expect(chain.asked).toEqual([`reattest/0x${vectors.message.slice(26, 90)}`]);
        chain.messages = answerOf({ 344: number(1001n) });
        await prepareClaim(move);
        chain.usedNonce = 1;
        await expect(prepareClaim(move)).rejects.toThrow('already arrived');
        chain.usedNonce = 0;
        chain.coin = 0n;
        await expect(prepareClaim(move)).rejects.toThrow('a little XDC');
        expect(chain.sent).toEqual([]);
    });
});
