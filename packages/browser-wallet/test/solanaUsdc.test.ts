/**
 * @jest-environment node
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { fromBase58, messageHash, messageOf, signMessage, transferMessage } from '../src/shared/solana/wire';
import {
    deriveAccount,
    followTransfers,
    getBalance,
    prepareTransfer,
    sendTransfer,
    solanaDevnet,
} from '../src/shared/usdc';
import { canReceive, readPayment } from '../src/shared/usdc/solana';
import vectors from './solanaVectors.json';

const owner = deriveAccount(solanaDevnet, vectors.seed, 'owner');
const agent = deriveAccount(solanaDevnet, vectors.seed, 'agent');
const shop = vectors.accounts[2];
const [ownerToken, agentToken, shopToken] = vectors.tokenAccounts;
const { mint, blockhash } = vectors;
const system = '11111111111111111111111111111111';
const token = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

type Held = { owner: string; amount: bigint; state?: number; mint?: string };
function tokenAccount({ owner: of, amount, state = 1, mint: type = mint }: Held) {
    const data = Buffer.alloc(165);
    data.set(fromBase58(type), 0);
    data.set(fromBase58(of), 32);
    data.writeBigUInt64LE(amount, 64);
    data[108] = state;
    return { owner: token, lamports: 2039280, data: [data.toString('base64'), 'base64'] };
}
const wallet = (lamports: number, program = system) => ({ owner: program, lamports, data: ['', 'base64'] });

type Found = { signature: string; raw: string; err: unknown; blockTime: number };
/** A small Solana server. */
const chain = {
    genesis,
    accounts: {} as Record<string, unknown>,
    height: 1000,
    slot: 5000,
    time: 0,
    valid: true,
    sent: [] as string[],
    statuses: {} as Record<string, unknown>,
    found: [] as Found[],
    seenSlot: 0,
    down: '',
    reads: 0,
};
let stored: Record<string, unknown> = {};
function answer(method: string, params: any[]): unknown {
    switch (method) {
        case 'getGenesisHash':
            return chain.genesis;
        case 'getMultipleAccounts':
            return { value: params[0].map((a: string) => chain.accounts[a] ?? null) };
        case 'getLatestBlockhash':
            return { value: { blockhash, lastValidBlockHeight: chain.height + 150 } };
        case 'getMinimumBalanceForRentExemption':
            return 2039280;
        case 'sendTransaction':
            chain.sent.push(params[0]);
            return 'x';
        case 'getEpochInfo':
            expect(params).toEqual([{ commitment: 'finalized' }]);
            return { absoluteSlot: chain.slot, blockHeight: chain.height };
        case 'getSignatureStatuses':
            return {
                context: { slot: chain.seenSlot },
                value: params[0].map((s: string) => chain.statuses[s] ?? null),
            };
        case 'getSignaturesForAddress': {
            expect(params[0]).toBe(agentToken);
            expect(params[1]).toMatchObject({ commitment: 'finalized', minContextSlot: chain.slot });
            const from = params[1].before ? chain.found.findIndex((f) => f.signature === params[1].before) + 1 : 0;
            return chain.found.slice(from, from + 1000).map(({ raw, ...f }) => ({ ...f, slot: 4990 }));
        }
        case 'getTransaction':
            chain.reads += 1;
            return { transaction: [chain.found.find((f) => f.signature === params[0])?.raw, 'base64'] };
        case 'getBlockTime':
            return chain.time;
        case 'isBlockhashValid':
            expect(params[0]).toBe(blockhash);
            return { value: chain.valid };
        case 'getBlock':
            return { blockhash: params[0] === 4990 ? shop : 'wrong' };
        default:
            throw new Error(method);
    }
}
beforeEach(() => {
    Object.assign(chain, {
        genesis,
        height: 1000,
        slot: 5000,
        time: 0,
        valid: true,
        sent: [],
        statuses: {},
        found: [],
    });
    Object.assign(chain, { seenSlot: 5000, down: '', reads: 0 });
    chain.accounts = {
        [owner.address]: wallet(10 ** 9),
        [ownerToken]: tokenAccount({ owner: owner.address, amount: 5_000_000n }),
        [shop]: wallet(10 ** 9),
        [shopToken]: tokenAccount({ owner: shop, amount: 0n }),
    };
    stored = {};
    let last: Promise<unknown> = Promise.resolve();
    const request = (_: string, task: () => Promise<unknown>) => {
        last = last.catch(() => undefined).then(task);
        return last;
    };
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request } } });
    (globalThis as any).chrome = {
        storage: {
            local: {
                get: async () => JSON.parse(JSON.stringify(stored)),
                set: async (value: object) => Object.assign(stored, JSON.parse(JSON.stringify(value))),
            },
        },
    };
    globalThis.fetch = jest.fn(async (url, init) => {
        expect(url).toBe('https://api.devnet.solana.com');
        const { method, params } = JSON.parse(String(init?.body));
        const result = answer(method, params);
        if (chain.down === method) throw new Error('connection lost');
        return { json: async () => ({ result }) } as Response;
    });
});
const prepare = (to = shop, amount = 1_000_000n) => prepareTransfer(solanaDevnet, owner.address, to, amount);

describe('sending USDC on Solana', () => {
    test('the balance is read from the standard account for the official USDC', async () => {
        expect(await getBalance(solanaDevnet, owner.address)).toEqual({ usdc: 5_000_000n, coin: 10n ** 9n });
        expect(await getBalance(solanaDevnet, agent.address)).toEqual({ usdc: 0n, coin: 0n });
        chain.accounts[ownerToken] = tokenAccount({ owner: owner.address, amount: 9n, mint: shop });
        await expect(getBalance(solanaDevnet, owner.address)).rejects.toThrow('Unreadable');
        chain.accounts[ownerToken] = tokenAccount({ owner: shop, amount: 9n });
        await expect(getBalance(solanaDevnet, owner.address)).rejects.toThrow('cannot be used');
    });

    test('a transfer that cannot work is refused before it is signed', async () => {
        await expect(prepare('abc')).rejects.toThrow('not a valid address');
        await expect(prepare(owner.address)).rejects.toThrow('sending from');
        await expect(prepare(shopToken)).rejects.toThrow('lost');
        await expect(prepare(mint)).rejects.toThrow('lost');
        await expect(prepare(shop, 0n)).rejects.toThrow('Enter an amount');
        await expect(prepare(shop, 5_000_001n)).rejects.toThrow('not enough USDC');
        chain.accounts[shop] = wallet(1, token);
        await expect(prepare()).rejects.toThrow('lost');
        chain.accounts[shop] = wallet(1);
        chain.accounts[shopToken] = tokenAccount({ owner: shop, amount: 0n, state: 2 });
        await expect(prepare()).rejects.toThrow('cannot be used');
        chain.accounts[shopToken] = tokenAccount({ owner: shop, amount: 0n });
        chain.accounts[owner.address] = wallet(895000);
        await expect(prepare()).rejects.toThrow('not enough SOL');
        delete chain.accounts[owner.address];
        await expect(prepare()).rejects.toThrow('needs a little SOL');
        chain.genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
        await expect(prepare()).rejects.toThrow('another network');
        expect(chain.sent).toEqual([]);
    });

    test('the fee includes the account of a recipient that never held USDC, and says so', async () => {
        expect(await prepare()).toMatchObject({ fee: 9000n, opens: false });
        delete chain.accounts[shopToken];
        expect(await prepare()).toMatchObject({ fee: 9000n + 2039280n, opens: true });
    });

    test('a transfer is sent once, and is done only when it is final', async () => {
        const sent = await sendTransfer(solanaDevnet, owner, await prepare());
        expect(chain.sent).toEqual([sent.raw]);
        await expect(sendTransfer(solanaDevnet, owner, await prepare())).rejects.toThrow('last transfer');
        const status = async () => (await followTransfers(solanaDevnet, owner.address))[0].status;
        expect(await status()).toBe('sent');
        expect(new Set(chain.sent).size).toBe(1);
        chain.statuses[sent.hash] = { err: null, confirmationStatus: 'confirmed' };
        expect(await status()).toBe('sent');
        chain.statuses[sent.hash] = { err: null, confirmationStatus: 'finalized' };
        expect(await status()).toBe('done');
    });

    test('a transfer counts as not sent only after its time is over on the final chain', async () => {
        await sendTransfer(solanaDevnet, owner, await prepare());
        const status = async () => (await followTransfers(solanaDevnet, owner.address))[0].status;
        chain.height = 1300;
        expect(await status()).toBe('sent');
        // The server that answers about the transfer may be behind.
        chain.height = 1301;
        chain.seenSlot = 4999;
        expect(await status()).toBe('sent');
        chain.seenSlot = 5000;
        chain.down = 'getSignatureStatuses';
        await expect(status()).rejects.toThrow('cannot be reached');
        chain.down = '';
        expect(await status()).toBe('replaced');
    });
});

describe('a payment that the agent handed out on Solana', () => {
    const now = Date.parse('2026-06-01T12:00:00Z');
    const message = (memo: string) =>
        transferMessage({
            feePayer: vectors.transactions[0].feePayer,
            from: agent.address,
            to: shop,
            mint,
            amount: 1000n,
            decimals: 6,
            blockhash,
            memo,
            units: 60000,
            microLamportsPerUnit: 1n,
        });
    const found = (memo: string, change = {}) => ({
        signature: `${memo}-signature`,
        raw: signMessage(message(memo), agent).raw,
        err: null,
        blockTime: now / 1000 + 20,
        ...change,
    });
    const read = (memo: string) => readPayment(solanaDevnet, agent.address, message(memo), now, now + 150000);

    test('is found by its content, whoever paid the fee', async () => {
        chain.found = [found('other'), found('mine')];
        expect(await read('mine')).toEqual({ ok: true, block: Buffer.from(fromBase58(shop)).toString('hex') });
        // What was read once is not read again.
        const { reads } = chain;
        await read('mine');
        expect(chain.reads).toBe(reads);
        chain.found = [found('failed', { err: { InstructionError: [2, 'x'] } })];
        expect(await read('failed')).toMatchObject({ ok: false });
        expect(messageHash(messageOf(chain.found[0].raw))).toBe(messageHash(message('failed')));
    });

    test('counts as absent only if it is expired by time and by blocks, and a later search finds nothing', async () => {
        chain.time = now / 1000 + 149;
        chain.valid = false;
        expect(await read('a')).toBeUndefined();
        chain.time = now / 1000 + 151;
        chain.valid = true;
        expect(await read('a')).toBeUndefined();
        chain.valid = false;
        expect(await read('a')).toBe('absent');
        chain.down = 'getSignaturesForAddress';
        await expect(read('a')).rejects.toThrow('cannot be reached');
    });

    test('is also found behind many small transfers from strangers', async () => {
        const dust = Array.from({ length: 1500 }, (_, i) => found('dust', { signature: `dust-${i}` }));
        chain.found = [...dust, found('late', { signature: 'late-1' })];
        chain.time = now / 1000 + 500;
        chain.valid = false;
        expect(await read('late')).toMatchObject({ ok: true });
    });

    test('goes only to an address that can receive USDC', async () => {
        expect(await canReceive(solanaDevnet, shop)).toBe(true);
        expect(await canReceive(solanaDevnet, agent.address)).toBe(false);
        chain.accounts[shopToken] = tokenAccount({ owner: agent.address, amount: 0n });
        await expect(canReceive(solanaDevnet, shop)).rejects.toThrow('cannot be used');
    });
});
