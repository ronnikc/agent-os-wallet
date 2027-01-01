/**
 * @jest-environment node
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import {
    chainLink,
    deriveAccount,
    followTransfers,
    getBalance,
    nearTestnet,
    prepareTransfer,
    sendTransfer,
} from '../src/shared/usdc';
import { canReceive, readPayment } from '../src/shared/usdc/near';
import { keyOfAccount } from '../src/shared/near/wire';
import { fromBase58, toBase58 } from '../src/shared/solana/wire';
import vectors from './nearVectors.json';

const owner = deriveAccount(nearTestnet, vectors.seed);
const agent = deriveAccount(nearTestnet, vectors.seed, 1);
const shop = 'shop.testnet';
const bytes = (value: unknown) => ({ result: [...Buffer.from(JSON.stringify(value))] });
const hashAt = (height: number) => toBase58(new Uint8Array(32).fill(height % 250));
class Refused extends Error {}

/** A small NEAR server. `keys` and `held` are lists of what changed at which height. */
type Change<T> = [height: number, value: T][];
const chain = {
    id: 'testnet',
    height: 5000,
    missing: [] as number[],
    coins: {} as Record<string, bigint>,
    keys: {} as Record<string, Change<number>>,
    held: {} as Record<string, Change<bigint>>,
    registered: [] as string[],
    sent: [] as { raw: string; until: string }[],
    results: {} as Record<string, object>,
    archived: {} as Record<string, object>,
    permission: 'FullAccess' as unknown,
    refuse: '',
    reads: 0,
};
const at = <T>(list: Change<T> | undefined, height: number) => list?.filter(([from]) => from <= height).pop()?.[1];
function query(p: any) {
    const height = p.block_id ?? chain.height;
    if (chain.missing.includes(height)) throw new Refused('UNKNOWN_BLOCK');
    chain.reads += 1;
    if (p.request_type === 'view_account') {
        if (chain.coins[p.account_id] === undefined) throw new Refused('UNKNOWN_ACCOUNT');
        return { amount: String(chain.coins[p.account_id]) };
    }
    if (p.request_type === 'view_access_key') {
        expect(p.public_key).toBe(keyOfAccount(p.account_id));
        const nonce = at(chain.keys[p.account_id], height);
        return nonce === undefined
            ? { error: 'access key does not exist while viewing' }
            : { nonce, permission: chain.permission, block_height: height, block_hash: hashAt(height) };
    }
    expect(p.account_id).toBe(nearTestnet.contract);
    const { account_id: account } = JSON.parse(Buffer.from(p.args_base64, 'base64').toString());
    if (p.method_name === 'ft_balance_of') return bytes(String(at(chain.held[account], height) ?? 0));
    if (p.method_name === 'storage_balance_of')
        return bytes(chain.registered.includes(account) ? { total: '1' } : null);
    return bytes({ min: '1250000000000000000000', max: '1250000000000000000000' });
}
function answer(method: string, p: any, old: boolean): unknown {
    if (method === 'query') return query(p);
    if (method === 'status') return { chain_id: chain.id };
    if (method === 'gas_price') return { gas_price: '100000000' };
    if (method === 'send_tx') {
        chain.sent.push({ raw: p.signed_tx_base64, until: p.wait_until });
        if (chain.refuse) throw new Refused(chain.refuse);
        return {};
    }
    expect(method).toBe('tx');
    const found = (old ? chain.archived : chain.results)[p.tx_hash];
    if (!found) throw new Refused('UNKNOWN_TRANSACTION');
    return found;
}
let stored: Record<string, unknown> = {};
beforeEach(() => {
    Object.assign(chain, { id: 'testnet', height: 5000, missing: [], sent: [], results: {}, archived: {} });
    Object.assign(chain, { permission: 'FullAccess', refuse: '', reads: 0, registered: [owner.address, shop] });
    chain.coins = { [owner.address]: 10n ** 24n, [shop]: 1n };
    chain.keys = { [owner.address]: [[1, 40]] };
    chain.held = { [owner.address]: [[1, 5_000_000n]] };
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
        expect([nearTestnet.rpc, nearTestnet.archive]).toContain(url);
        const { method, params } = JSON.parse(String(init?.body));
        try {
            const result = answer(method, params, url === nearTestnet.archive);
            return { json: async () => ({ result }) } as Response;
        } catch (e) {
            const { message } = e as Error;
            if (!(e instanceof Refused)) throw e;
            return { json: async () => ({ error: { cause: { name: message }, message: 'Server error' } }) } as Response;
        }
    });
});
const prepare = (to = shop, amount = 1_000_000n) => prepareTransfer(nearTestnet, owner.address, to, amount);
const gas = 30n * 10n ** 12n;
const price = 10n ** 9n;

describe('sending USDC on NEAR', () => {
    test('an account can hold USDC before it exists', async () => {
        expect(await getBalance(nearTestnet, owner.address)).toEqual({ usdc: 5_000_000n, coin: 10n ** 24n });
        chain.held[agent.address] = [[1, 7n]];
        expect(await getBalance(nearTestnet, agent.address)).toEqual({ usdc: 7n, coin: 0n, closed: true });
        expect(chainLink(nearTestnet, 'tx', 'abc')).toBe('https://testnet.nearblocks.io/txns/abc');
    });

    test('a transfer that cannot work is refused before it is signed', async () => {
        await expect(prepare('near')).rejects.toThrow('not a valid address');
        await expect(prepare(owner.address)).rejects.toThrow('sending from');
        await expect(prepare(nearTestnet.contract)).rejects.toThrow('lost');
        await expect(prepare('typing-mistake.testnet')).rejects.toThrow('no account with this name');
        await expect(prepare(shop, 0n)).rejects.toThrow('Enter an amount');
        await expect(prepare(shop, 5_000_001n)).rejects.toThrow('not enough USDC');
        chain.coins[owner.address] = 1000n;
        await expect(prepare()).rejects.toThrow('not enough NEAR');
        delete chain.coins[owner.address];
        await expect(prepare()).rejects.toThrow('needs a little NEAR');
        chain.coins[owner.address] = 10n ** 24n;
        // A key that may only call some contracts cannot pay.
        chain.permission = { FunctionCall: {} };
        await expect(prepare()).rejects.toThrow('needs a little NEAR');
        chain.id = 'mainnet';
        await expect(prepare()).rejects.toThrow('another network');
        expect(chain.sent).toEqual([]);
    });

    test('the fee includes registering and opening the recipient, and the owner sees both', async () => {
        expect(await prepare()).toMatchObject({ fee: gas * price + 2n, opens: false, first: false });
        chain.registered = [owner.address];
        const register = 10n * 10n ** 12n * price + 1250000000000000000000n;
        expect(await prepare()).toMatchObject({ fee: gas * price + register + 2n, opens: true, first: false });
        const both = await prepare(agent.address);
        expect(both).toMatchObject({ opens: true, first: true });
        const sent = await sendTransfer(nearTestnet, owner, both);
        // The account is opened first, because the numbers of the two transactions only count up.
        expect(chain.sent).toEqual([
            { raw: sent.first, until: 'INCLUDED' },
            { raw: sent.raw, until: 'NONE' },
        ]);
        expect(sent.nonce).toBe(42);
        const text = Buffer.from(sent.raw, 'base64').toString('latin1');
        expect(text).toContain(`{"account_id":"${agent.address}","registration_only":true}`);
        expect(text).toContain(`{"receiver_id":"${agent.address}","amount":"1000000"}`);
    });

    test('a transfer is sent once, and is done only when it is final', async () => {
        const sent = await sendTransfer(nearTestnet, owner, await prepare());
        await expect(sendTransfer(nearTestnet, owner, await prepare())).rejects.toThrow('last transfer');
        const status = async () => (await followTransfers(nearTestnet, owner.address))[0].status;
        expect(await status()).toBe('sent');
        expect(new Set(chain.sent.map(({ raw }) => raw)).size).toBe(1);
        chain.results[sent.hash] = { final_execution_status: 'EXECUTED', status: { SuccessValue: '' } };
        expect(await status()).toBe('sent');
        chain.results = {};
        // Another server keeps what this one forgot.
        chain.keys[owner.address] = [[1, 41]];
        chain.archived[sent.hash] = { final_execution_status: 'FINAL', status: { SuccessValue: '' } };
        expect(await status()).toBe('done');
    });

    test.each([
        ['failed', { results: { final_execution_status: 'FINAL', status: { Failure: {} } } }],
        ['replaced', { nonce: 41 }],
        ['replaced', { refuse: 'Expired' }],
        ['sent', { refuse: 'InvalidNonce' }],
    ])('a transfer ends as %s only with proof', async (end, { results, nonce, refuse }: any) => {
        const sent = await sendTransfer(nearTestnet, owner, await prepare());
        if (results) chain.results[sent.hash] = results;
        if (nonce) chain.keys[owner.address] = [[1, nonce]];
        chain.refuse = refuse ?? '';
        expect((await followTransfers(nearTestnet, owner.address))[0].status).toBe(end);
    });
});

describe('a payment that the agent handed out on NEAR', () => {
    const read = (nonce: number, lastBlock = 4057) => readPayment(nearTestnet, agent.address, nonce, lastBlock);
    const use = (nonce: number, height = 4020) => {
        chain.keys[agent.address] = [
            [3000, 10],
            [height, nonce],
        ];
        chain.held[agent.address] = [[1, 100n]];
    };

    test('is found by its number, with the block that used it, also where blocks are missing', async () => {
        use(11);
        chain.held[agent.address].push([4022, 90n]);
        chain.missing = [4010, 4011, 4019, 4021, 4057, 4062];
        expect(await read(11)).toEqual({ ok: true, block: Buffer.from(fromBase58(hashAt(4020))).toString('hex') });
        const { reads } = chain;
        await read(11);
        // The search is not repeated.
        expect(chain.reads - reads).toBe(2);
    });

    test('counts as absent only after its last block', async () => {
        chain.keys[agent.address] = [[3000, 20]];
        chain.height = 4062;
        expect(await read(21)).toBeUndefined();
        chain.height = 4063;
        expect(await read(21)).toBe('absent');
        // Only a payment after that used a higher number.
        chain.keys[agent.address].push([4500, 22]);
        chain.height = 5000;
        expect(await read(21)).toBe('absent');
    });

    test('counts as used if a later payment came at the same time', async () => {
        use(33);
        chain.held[agent.address].push([4022, 90n]);
        expect(await read(32)).toMatchObject({ ok: true });
    });

    test('counts as failed only long after the money should have moved', async () => {
        use(41);
        chain.height = 4320;
        expect(await read(41)).toBeUndefined();
        chain.height = 4321;
        expect(await read(41)).toMatchObject({ ok: false });
        // Money that came in hides what happened. Then the payment counts.
        chain.held[agent.address].push([4200, 150n]);
        expect(await read(41)).toMatchObject({ ok: true });
    });

    test('stays open while the servers cannot answer', async () => {
        expect(await read(51)).toBeUndefined();
        use(51);
        chain.missing = Array.from({ length: 3000 }, (_, i) => 2000 + i);
        await expect(read(51)).rejects.toThrow('Server error');
    });

    test('goes only to an account that is registered for USDC', async () => {
        expect(await canReceive(nearTestnet, shop)).toBe(true);
        expect(await canReceive(nearTestnet, agent.address)).toBe(false);
    });
});
