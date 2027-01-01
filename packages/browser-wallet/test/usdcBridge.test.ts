/**
 * @jest-environment node
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import {
    base,
    baseSepolia,
    canMove,
    deriveAccount,
    followMoves,
    Move,
    movesOf,
    nearTestnet,
    prepareMove,
    prepareTransfer,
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
};
let stored: Record<string, any> = {};
const alarms = jest.fn();

const tokenAccount = (of: string, amount: bigint) => {
    const data = Buffer.alloc(165);
    data.set(fromBase58(solanaDevnet.mint), 0);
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
        [solanaOwner.address]: { owner: '1'.repeat(32), lamports, data: ['', 'base64'] },
    };
};

function answer(url: string, method: string, params: any[]): unknown {
    switch (method) {
        case 'eth_chainId':
            return hex(url.includes('apothem') ? 51 : 84532);
        case 'eth_call':
            return hex(params[0].data.startsWith('0x70a08231') ? chain.usdc : 1000);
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
            expect(url.startsWith('https://iris-api-sandbox.circle.com/v2/')).toBe(true);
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

test('only test money can move, and never between test money and real money', async () => {
    const list = [baseSepolia, xdcApothem, solanaDevnet, nearTestnet, base, xdc, solana];
    const pairs = list.flatMap((a) => list.filter((b) => canMove(a, b)).map((b) => `${a.name} > ${b.name}`));
    expect(pairs).toEqual([
        'Base Sepolia > XDC Apothem',
        'Base Sepolia > Solana Devnet',
        'XDC Apothem > Base Sepolia',
        'XDC Apothem > Solana Devnet',
        'Solana Devnet > Base Sepolia',
        'Solana Devnet > XDC Apothem',
    ]);
    await expect(prepareMove(base, xdc, owner.address, owner.address, 5_000_000n)).rejects.toThrow('yet');
    await expect(prepareMove(baseSepolia, xdc, owner.address, owner.address, 5_000_000n)).rejects.toThrow('yet');
    expect(fetch).not.toHaveBeenCalled();
    expect(list.every((n) => usdcNetworkOf(n.id) === n)).toBe(true);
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
