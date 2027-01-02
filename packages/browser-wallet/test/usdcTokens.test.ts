/**
 * @jest-environment node
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { mainnet, testnet } from '../src/shared/constants/networkConfiguration';
import {
    fromBase58,
    messageOf,
    metadataOf,
    newTokenProgram,
    tokenAccountOf,
    tokenProgram,
} from '../src/shared/solana/wire';
import {
    addedTo,
    AddedToken,
    base,
    deriveAccount,
    findHistory,
    followTransfers,
    getBalance,
    isAdded,
    isKnown,
    knownTokens,
    loadTransfers,
    nearMainnet,
    prepareTransfer,
    readToken,
    sendTransfer,
    solana,
    Token,
    usdcNetworks,
    withToken,
    xdc,
} from '../src/shared/usdc';
import vectors from './evmVectors.json';

const { seed } = vectors;
const owner = deriveAccount(base, seed);
const shop = vectors.addresses[7];
const other = '0x1111111111111111111111111111111111111111';
const hex = (n: bigint | number) => `0x${n.toString(16)}`;
const word = (n: bigint | number) => `0x${n.toString(16).padStart(64, '0')}`;
const text = (s: string) => {
    const bytes = Buffer.from(s);
    return `${word(32)}${word(bytes.length).slice(2)}${bytes
        .toString('hex')
        .padEnd(Math.ceil(bytes.length / 32) * 64, '0')}`;
};
const mint = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

/** What the networks answer. */
const world = {
    /** By the first four bytes of the call. */
    calls: {} as Record<string, string>,
    asked: [] as string[],
    sent: [] as string[],
    receipts: {} as Record<string, object>,
    accounts: {} as Record<string, unknown>,
    parsed: {} as Record<string, unknown>,
    sizes: [] as number[],
    views: {} as Record<string, unknown>,
    down: false,
    logs: [] as object[],
};
const [symbolOf, nameOf, decimalsOf] = ['0x95d89b41', '0x06fdde03', '0x313ce567'];
const onEvm = (symbol: string, name: string, decimals: number | bigint = 18) => {
    world.calls = { [symbolOf]: text(symbol), [nameOf]: text(name), [decimalsOf]: word(decimals) };
};
function answer(method: string, params: any): unknown {
    switch (method) {
        case 'eth_chainId':
            return hex(8453);
        case 'eth_call': {
            const { to, data } = params[0];
            if (to === '0x420000000000000000000000000000000000000F') return hex(1000);
            world.asked.push(to);
            const found = world.calls[data.slice(0, 10)];
            if (found === undefined) throw new Error('execution reverted');
            return found;
        }
        case 'eth_getBalance':
            return hex(10n ** 16n);
        case 'eth_getTransactionCount':
            return hex(3);
        case 'eth_maxPriorityFeePerGas':
            return hex(1000);
        case 'eth_getBlockByNumber':
            return { baseFeePerGas: hex(5000), timestamp: hex(1000) };
        case 'eth_estimateGas':
            world.asked.push(params[0].to);
            return hex(50000);
        case 'eth_sendRawTransaction':
            world.sent.push(params[0]);
            return 'x';
        case 'eth_getTransactionReceipt':
            return world.receipts[params[0]] ?? null;
        case 'eth_blockNumber':
            return hex(1000);
        case 'eth_getLogs':
            world.asked.push(params[0].address);
            return world.logs.splice(0);
        case 'getGenesisHash':
            return genesis;
        case 'getMultipleAccounts':
            return {
                value: params[0].map(
                    (a: string) => (params[1].encoding === 'jsonParsed' ? world.parsed : world.accounts)[a] ?? null
                ),
            };
        case 'getMinimumBalanceForRentExemption':
            world.sizes.push(params[0]);
            return 2000000;
        case 'getLatestBlockhash':
            return { value: { blockhash: genesis, lastValidBlockHeight: 100 } };
        case 'query': {
            const key = `${params.account_id}.${params.method_name}`;
            if (params.account_id === 'nobody.near') throw new Error('Server error');
            if (!(key in world.views)) return { error: 'MethodResolveError(MethodNotFound)' };
            return { result: [...Buffer.from(JSON.stringify(world.views[key]))] };
        }
        default:
            throw new Error(method);
    }
}
let stored: Record<string, any> = {};
beforeEach(() => {
    Object.assign(world, {
        asked: [],
        sent: [],
        receipts: {},
        accounts: {},
        parsed: {},
        sizes: [],
        views: {},
        logs: [],
    });
    world.down = false;
    onEvm('ABC', 'Alphabet');
    stored = {};
    const request = (_: string, task: () => Promise<unknown>) => task();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request } } });
    (globalThis as any).chrome = {
        storage: {
            local: {
                get: async (key: string) => ({ [key]: stored[key] }),
                set: async (v: object) => Object.assign(stored, JSON.parse(JSON.stringify(v))),
            },
        },
    };
    (globalThis as any).fetch = async (_: string, { body }: { body: string }) => {
        if (world.down) throw new Error('offline');
        const { method, params } = JSON.parse(body);
        try {
            const result = answer(method, params);
            return { json: async () => ({ result }) };
        } catch (e) {
            return { json: async () => ({ error: { message: (e as Error).message } }) };
        }
    };
});
const mintOf = (program: string, extensions: object[] = [], decimals = 5) => ({
    owner: program,
    data: { parsed: { type: 'mint', info: { decimals, extensions } } },
});
const state = (extension: string, value: object) => ({ extension, state: value });
const names = (symbol: string, name = symbol) => state('tokenMetadata', { symbol, name });

test('the short list has addresses that each network accepts, and never USDC', () => {
    [mainnet, testnet].forEach(({ genesisHash }) =>
        usdcNetworks(genesisHash).forEach((network) =>
            knownTokens(network).forEach((k) => {
                expect(k.symbol).not.toBe('USDC');
                expect(isKnown(network, k.contract)).toBe(true);
            })
        )
    );
    expect(isKnown(base, '0x60A3E35CC302BFA44CB288BC5A4F316FDB1ADB42'.replace('0X', '0x'))).toBe(true);
    expect(isKnown(solana, mint)).toBe(false);
});

test('a token takes the place of USDC, and the network itself stays as it was', async () => {
    const abc: Token = { contract: other, symbol: 'ABC', name: 'Alphabet', decimals: 18 };
    const view = withToken(base, abc);
    expect(withToken(base, { ...abc })).toBe(view);
    expect(base.token).toBeUndefined();
    expect(base.usdc.contract).toBe('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
    world.calls['0x70a08231'] = word(7n);
    expect((await getBalance(view, owner.address)).usdc).toBe(7n);
    expect(world.asked).toEqual([other]);
    expect(withToken(solana, { ...abc, contract: mint })).toMatchObject({ mint, id: solana.id });
    expect(withToken(nearMainnet, { ...abc, contract: 'abc.near' })).toMatchObject({ contract: 'abc.near' });
});

test('reads a token on Base and XDC Network', async () => {
    expect(await readToken(base, ` ${other} `)).toEqual({
        contract: other,
        symbol: 'ABC',
        name: 'Alphabet',
        decimals: 18,
    });
    expect((await readToken(xdc, `xdc${other.slice(2)}`)).contract).toBe(other);
    // Some old tokens answer with 32 bytes.
    world.calls[symbolOf] = `0x${Buffer.from('MKR').toString('hex').padEnd(64, '0')}`;
    expect((await readToken(base, other)).symbol).toBe('MKR');
});

test('says when there is no token, and does not mix that up with a server that is down', async () => {
    world.calls = { [symbolOf]: '0x', [nameOf]: '0x', [decimalsOf]: '0x' };
    await expect(readToken(base, other)).rejects.toThrow('There is no token with this address on Base.');
    world.calls = {};
    await expect(readToken(base, other)).rejects.toThrow('There is no token');
    onEvm('ABC', 'Alphabet', 2n ** 200n);
    await expect(readToken(base, other)).rejects.toThrow('There is no token');
    onEvm('\u202e\u200b', 'x');
    await expect(readToken(base, other)).rejects.toThrow('There is no token');
    await expect(readToken(base, 'hello')).rejects.toThrow('valid address');
    await expect(readToken(solana, owner.address)).rejects.toThrow();
    await expect(readToken(nearMainnet, 'nobody.near')).rejects.toThrow('There is no token');
    world.down = true;
    await expect(readToken(base, other)).rejects.toThrow('cannot be reached');
    await expect(readToken(nearMainnet, 'nobody.near')).rejects.toThrow('cannot be reached');
});

test('refuses what only has the name of a well-known token', async () => {
    for (const [symbol, name] of [
        ['USDC', 'x'],
        ['usdc ', 'x'],
        ['U.S.D.C', 'x'],
        ['USDС', 'x'],
        ['ＵＳＤＣ', 'x'],
        ['ABC', 'USD Coin'],
        ['EURC', 'Euro'],
        ['USD₮', 'Tether'],
        ['АBC', 'x'],
    ]) {
        onEvm(symbol, name);
        // eslint-disable-next-line no-await-in-loop
        await expect(readToken(base, other)).rejects.toThrow('This is not the real');
    }
    // Names that are honest about it are fine, and so is the real one.
    onEvm('USDC.e', 'Bridged USDC');
    expect((await readToken(base, other)).symbol).toBe('USDC.e');
    onEvm('EURC', 'EURC', 6);
    expect((await readToken(base, knownTokens(base)[0].contract)).symbol).toBe('EURC');
    onEvm('USDC', 'USD Coin', 6);
    await expect(readToken(base, base.usdc.contract)).rejects.toThrow('already in your list');
});

test('a name cannot change the text around it', async () => {
    onEvm('A\u202eB\nC'.padEnd(40, 'x'), `  Long${' name'.repeat(20)}`);
    const { symbol, name } = await readToken(base, other);
    expect(symbol).toBe('A B Cxxxxxxx');
    expect(name).toHaveLength(40);
});

test('reads a token on Solana, with its name from where most of them keep it', async () => {
    const field = (s: string, size: number) => {
        const bytes = Buffer.alloc(4 + size);
        bytes.writeUInt32LE(size, 0);
        bytes.write(s, 4);
        return bytes;
    };
    const metadata = (of: string) => ({
        owner: 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s',
        data: [
            Buffer.concat([
                Buffer.alloc(33, 4),
                Buffer.from(fromBase58(of)),
                field('Bonk', 32),
                field('BONK', 10),
                field('https://x', 200),
            ]).toString('base64'),
            'base64',
        ],
    });
    world.parsed = { [mint]: mintOf(tokenProgram), [metadataOf(mint)]: metadata(mint) };
    expect(await readToken(solana, mint)).toEqual({ contract: mint, symbol: 'BONK', name: 'Bonk', decimals: 5 });
    // Without a name, or with that of another token, there is nothing to show.
    world.parsed[metadataOf(mint)] = metadata(genesis);
    await expect(readToken(solana, mint)).rejects.toThrow('There is no token');
    // A wallet, or a token account, is no token.
    world.parsed = { [mint]: { owner: tokenProgram, data: { parsed: { type: 'account', info: {} } } } };
    await expect(readToken(solana, mint)).rejects.toThrow('There is no token');
});

test('takes newer tokens on Solana only if a transfer moves exactly what it says', async () => {
    const fee = (older: number, newer: number) =>
        state('transferFeeConfig', {
            olderTransferFee: { transferFeeBasisPoints: older },
            newerTransferFee: { transferFeeBasisPoints: newer },
        });
    const read = (...extensions: object[]) => {
        world.parsed = { [mint]: mintOf(newTokenProgram, [names('ABC'), ...extensions]) };
        return readToken(solana, mint);
    };
    expect(await read(fee(0, 0), state('transferHook', { programId: null }), state('permanentDelegate', {}))).toEqual({
        contract: mint,
        symbol: 'ABC',
        name: 'ABC',
        decimals: 5,
        program: newTokenProgram,
    });
    // eslint-disable-next-line no-await-in-loop
    for (const rule of [
        fee(0, 100),
        fee(100, 0),
        state('transferHook', { programId: genesis }),
        state('defaultAccountState', { accountState: 'frozen' }),
        state('pausableConfig', { paused: true }),
        state('scaledUiAmountConfig', {}),
        state('nonTransferable', {}),
        state('somethingNew', {}),
    ])
        await expect(read(rule)).rejects.toThrow('rules that this wallet does not support');
});

test('sends a newer token on Solana with its own program, unless its rules changed', async () => {
    const [from, to] = [deriveAccount(solana, seed), deriveAccount(solana, seed, 5)];
    const token: Token = { contract: mint, symbol: 'ABC', name: 'ABC', decimals: 5, program: newTokenProgram };
    const view = withToken(solana, token);
    const place = tokenAccountOf(from.address, mint, newTokenProgram);
    expect(place).not.toBe(tokenAccountOf(from.address, mint));
    const held = Buffer.alloc(187);
    held.set(fromBase58(mint), 0);
    held.set(fromBase58(from.address), 32);
    held.writeBigUInt64LE(900n, 64);
    held[108] = 1;
    held[165] = 2;
    world.accounts = {
        [place]: { owner: newTokenProgram, lamports: 1, data: [held.toString('base64'), 'base64'] },
        [from.address]: { owner: '11111111111111111111111111111111', lamports: 10 ** 9, data: ['', 'base64'] },
    };
    world.parsed = { [mint]: mintOf(newTokenProgram, [names('ABC')]) };
    expect((await getBalance(view, from.address)).usdc).toBe(900n);
    await expect(prepareTransfer(view, from.address, to.address, 901n)).rejects.toThrow('not enough ABC');
    const prepared = await prepareTransfer(view, from.address, to.address, 300n);
    expect(prepared.opens).toBe(true);
    expect(world.sizes).toEqual([187]);
    const message = Buffer.from(messageOf((await prepared.sign(from)).raw));
    const has = (address: string) => message.includes(Buffer.from(fromBase58(address)));
    expect([newTokenProgram, place, tokenAccountOf(to.address, mint, newTokenProgram), mint].every(has)).toBe(true);
    expect(has(tokenProgram)).toBe(false);
    // transferChecked, with the amount and the decimals of this token
    expect(message.includes(Buffer.from([12, 44, 1, 0, 0, 0, 0, 0, 0, 5]))).toBe(true);
    // An account of a mint is not one of a wallet.
    held[165] = 1;
    world.accounts[place] = { owner: newTokenProgram, lamports: 1, data: [held.toString('base64'), 'base64'] };
    await expect(getBalance(view, from.address)).rejects.toThrow('Unreadable');
    world.parsed = { [mint]: mintOf(newTokenProgram, [names('ABC'), state('transferHook', { programId: genesis })]) };
    await expect(prepareTransfer(view, from.address, to.address, 300n)).rejects.toThrow('does not support');
});

test('reads a token on NEAR, and refuses one that accounts cannot register for', async () => {
    world.views = {
        'wrap.near.ft_metadata': { symbol: 'wNEAR', name: 'Wrapped NEAR', decimals: 24, icon: 'data:x' },
        'wrap.near.storage_balance_bounds': { min: '1250000000000000000000' },
        'odd.near.ft_metadata': { symbol: 'ODD', name: 'Odd', decimals: 2 },
        'usdcoin.near.ft_metadata': { symbol: 'USDC', name: 'USDC', decimals: 6 },
        'usdcoin.near.storage_balance_bounds': { min: '1' },
    };
    expect(await readToken(nearMainnet, 'wrap.near')).toEqual({
        contract: 'wrap.near',
        symbol: 'wNEAR',
        name: 'Wrapped NEAR',
        decimals: 24,
    });
    await expect(readToken(nearMainnet, 'odd.near')).rejects.toThrow('does not support');
    await expect(readToken(nearMainnet, 'usdcoin.near')).rejects.toThrow('This is not the real USDC');
});

test('a payment in another token is recorded with it, and the two lists stay apart', async () => {
    const token: Token = { contract: other, symbol: 'ABC', name: 'Alphabet', decimals: 18 };
    const view = withToken(base, token);
    const amount = 5n * 10n ** 18n;
    world.calls = { '0x70a08231': word(amount), '0xa9059cbb': word(1n) };
    await expect(prepareTransfer(view, owner.address, other, 1n)).rejects.toThrow('is lost');
    await expect(prepareTransfer(view, owner.address, shop, amount + 1n)).rejects.toThrow('not enough ABC');
    // Some tokens say no without stopping the transaction.
    world.calls['0xa9059cbb'] = word(0n);
    await expect(prepareTransfer(view, owner.address, shop, amount)).rejects.toThrow('refuses the transfer');
    world.calls['0xa9059cbb'] = '0x';
    world.asked = [];
    const prepared = await prepareTransfer(view, owner.address, shop, amount);
    expect(new Set(world.asked)).toEqual(new Set([other]));
    const sent = await sendTransfer(view, owner, prepared);
    expect(world.sent[0]).toContain(other.slice(2));
    expect(sent).toMatchObject({ token, amount: amount.toString(), network: base.id });
    expect(await loadTransfers(view, owner.address)).toHaveLength(1);
    expect(await loadTransfers(base, owner.address)).toHaveLength(0);
    // Its number is in use, so USDC waits as well.
    world.calls['0xa9059cbb'] = word(1n);
    const second = await prepareTransfer(base, owner.address, shop, 1n);
    await expect(sendTransfer(base, owner, second)).rejects.toThrow('Wait until the last transfer is confirmed.');
    // The page of USDC follows it too.
    world.receipts[sent.hash] = { status: '0x1' };
    expect(await followTransfers(base, owner.address)).toEqual([]);
    expect((await loadTransfers(view, owner.address))[0].status).toBe('done');
});

test('the payments of a token are searched at its contract, and kept apart', async () => {
    const view = withToken(base, { contract: other, symbol: 'ABC', name: 'Alphabet', decimals: 18 });
    const address = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
    world.logs = [
        {
            topics: ['0xddf2', address(shop), address(owner.address)],
            data: word(9n),
            blockNumber: hex(500),
            transactionHash: '0xaa',
            logIndex: '0x0',
        },
    ];
    expect(await findHistory(view, owner.address)).toMatchObject([{ amount: '9', out: false }]);
    expect(new Set(world.asked)).toEqual(new Set([other]));
    expect(await findHistory(base, owner.address)).toEqual([]);
});

test('added tokens belong to one Concordium account and one network', () => {
    const token: Token = { contract: other, symbol: 'ABC', name: 'Alphabet', decimals: 18 };
    const list: AddedToken[] = [
        { ...token, network: base.id, account: 'one' },
        { ...token, network: xdc.id, account: 'two' },
        { ...token, network: 'gone', account: 'one' },
    ];
    const networks = usdcNetworks(mainnet.genesisHash);
    expect(addedTo(list, 'one', networks)).toEqual([withToken(base, token)]);
    expect(addedTo(list, 'one', usdcNetworks(testnet.genesisHash))).toEqual([]);
    expect(isAdded(list, 'one', base, other)).toBe(true);
    expect(isAdded(list, 'two', base, other)).toBe(false);
    expect(isAdded(list, 'one', xdc, other)).toBe(false);
});
