/**
 * @jest-environment node
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { mainnet, testnet } from '../src/shared/constants/networkConfiguration';
import {
    baseSepolia,
    followTransfers,
    getBalance,
    loadTransfers,
    prepareTransfer,
    sendTransfer,
    nearTestnet,
    solanaDevnet,
    usdcNetworks,
    xdcApothem,
} from '../src/shared/usdc';
import { deriveEvmAccount } from '../src/shared/evm/signing';
import vectors from './evmVectors.json';

const owner = deriveEvmAccount(vectors.seed, 0);
const shop = vectors.addresses[7];
const hex = (n: bigint | number) => `0x${n.toString(16)}`;

/** A small Ethereum-type server. `lose` drops the answers of a method, `refuse` answers with an error. */
const chain = {
    usdc: 5_000_000n,
    eth: 10n ** 15n,
    id: 84532,
    nonce: 3,
    sent: [] as string[],
    mined: new Map<string, number>(),
    lose: '',
    refuse: '',
};
let stored: Record<string, unknown> = {};

function answer(method: string, params: any[]): unknown {
    switch (method) {
        case 'eth_chainId':
            return hex(chain.id);
        case 'eth_call':
            if (params[0].data.startsWith('0x70a08231')) {
                // Only the official USDC contract is ever asked.
                expect(params[0].to).toBe(
                    chain.id === 51
                        ? '0xb5AB69F7bBada22B28e79C8FFAECe55eF1c771D4'
                        : '0x036CbD53842c5426634e7929541eC2318f3dCF7e'
                );
                return hex(chain.usdc);
            }
            // Only networks on top of Ethereum have this contract.
            expect(chain.id).toBe(84532);
            return hex(1_000_000);
        case 'eth_getBalance':
            return hex(chain.eth);
        case 'eth_getTransactionCount':
            return hex(chain.nonce);
        case 'eth_maxPriorityFeePerGas':
            return hex(1_000_000);
        case 'eth_getBlockByNumber':
            return { baseFeePerGas: hex(5_000_000) };
        case 'eth_estimateGas':
            return hex(50_000);
        case 'eth_sendRawTransaction':
            chain.sent.push(params[0]);
            return '0x1';
        case 'eth_getTransactionReceipt':
            return chain.mined.has(params[0]) ? { status: hex(chain.mined.get(params[0]) as number) } : null;
        default:
            throw new Error(method);
    }
}

beforeEach(() => {
    Object.assign(chain, { usdc: 5_000_000n, eth: 10n ** 15n, id: 84532, nonce: 3, sent: [], lose: '', refuse: '' });
    chain.mined.clear();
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
        storage: {
            local: {
                get: async () => JSON.parse(JSON.stringify(stored)),
                set: async (value: object) => Object.assign(stored, JSON.parse(JSON.stringify(value))),
            },
        },
    };
    globalThis.fetch = jest.fn(async (_url, init) => {
        const { method, params } = JSON.parse(String(init?.body));
        const result = answer(method, params);
        if (chain.lose === method) throw new Error('connection lost');
        return { json: async () => (chain.refuse === method ? { error: { message: 'no' } } : { result }) } as Response;
    });
});

const prepare = (to = shop, amount = 1_000_000n) => prepareTransfer(baseSepolia, owner.address, to, amount);

test('USDC is offered on test networks only, until the Mainnet test', () => {
    expect(usdcNetworks(testnet.genesisHash)).toEqual([baseSepolia, xdcApothem, solanaDevnet, nearTestnet]);
    expect(usdcNetworks(mainnet.genesisHash)).toEqual([]);
    expect(usdcNetworks(undefined)).toEqual([]);
});

test('on XDC the fee is in XDC, and an address may start with xdc', async () => {
    chain.id = 51;
    const onXdc = (to: string) => prepareTransfer(xdcApothem, owner.address, to, 1_000_000n);
    const prepared = await onXdc(shop.replace('0x', 'xdc'));
    expect(prepared).toMatchObject({ to: shop, fee: 60_000n * 11_000_000n });
    await expect(prepare(shop.replace('0x', 'xdc'))).rejects.toThrow('not a valid address');
    await sendTransfer(xdcApothem, owner, prepared);
    // Both networks use the same account, and each has its own list.
    expect(await loadTransfers(baseSepolia, owner.address)).toEqual([]);
    expect(await loadTransfers(xdcApothem, owner.address)).toHaveLength(1);
    chain.eth = 0n;
    await expect(onXdc(shop)).rejects.toThrow('needs a little XDC on XDC Apothem');
});

test('the balance is read from the official USDC contract', async () => {
    expect(await getBalance(baseSepolia, owner.address)).toEqual({ usdc: 5_000_000n, coin: 10n ** 15n });
});

test('a transfer that cannot work is refused before it is signed', async () => {
    await expect(prepare('0x123')).rejects.toThrow('not a valid address');
    await expect(prepare(shop.replace('C', 'c'))).rejects.toThrow('typing mistake');
    await expect(prepare(owner.address)).rejects.toThrow('sending from');
    await expect(prepare(baseSepolia.usdc.contract)).rejects.toThrow('lost');
    await expect(prepare(`0x${'0'.repeat(40)}`)).rejects.toThrow('lost');
    await expect(prepare(shop, 0n)).rejects.toThrow('Enter an amount');
    await expect(prepare(shop, 5_000_001n)).rejects.toThrow('not enough USDC');
    chain.eth = 0n;
    await expect(prepare()).rejects.toThrow('needs a little ETH');
    chain.eth = 1_000_000_000n;
    await expect(prepare()).rejects.toThrow('not enough ETH');
    chain.id = 8453;
    await expect(prepare()).rejects.toThrow('another network');
    expect(chain.sent).toEqual([]);
});

test('the shown fee is the most that the network can take', async () => {
    // 50,000 gas and a fifth on top, at twice the current price plus the tip, plus the fee for Ethereum.
    expect((await prepare()).fee).toBe(60_000n * 11_000_000n + 1_000_000n);
});

test('a transfer is recorded, sent once and followed until it is in the chain', async () => {
    const sent = await sendTransfer(baseSepolia, owner, await prepare());
    expect(chain.sent).toEqual([sent.raw]);
    expect(await loadTransfers(baseSepolia, owner.address)).toEqual([expect.objectContaining({ status: 'sent' })]);
    await expect(sendTransfer(baseSepolia, owner, await prepare())).rejects.toThrow('last transfer');
    chain.mined.set(sent.hash, 1);
    expect((await followTransfers(baseSepolia, owner.address))[0].status).toBe('done');
});

test('two clicks at the same moment send one transfer', async () => {
    const prepared = await prepare();
    const results = await Promise.allSettled([1, 2].map(() => sendTransfer(baseSepolia, owner, prepared)));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(chain.sent).toHaveLength(1);
});

test.each(['lose', 'refuse'] as const)('after a problem (%s) only the same transaction is sent again', async (kind) => {
    const prepared = await prepare();
    chain[kind] = 'eth_sendRawTransaction';
    const sent = await sendTransfer(baseSepolia, owner, prepared);
    await followTransfers(baseSepolia, owner.address);
    expect(new Set(chain.sent)).toEqual(new Set([sent.raw]));
    expect((await loadTransfers(baseSepolia, owner.address))[0].status).toBe('sent');
});

test('a transfer counts as not paid only when its number was used by another one', async () => {
    const sent = await sendTransfer(baseSepolia, owner, await prepare());
    chain.lose = 'eth_getTransactionReceipt';
    chain.nonce = 4;
    await expect(followTransfers(baseSepolia, owner.address)).rejects.toThrow('cannot be reached');
    expect((await loadTransfers(baseSepolia, owner.address))[0].status).toBe('sent');
    chain.lose = '';
    expect((await followTransfers(baseSepolia, owner.address))[0].status).toBe('replaced');
    chain.mined.set(sent.hash, 0);
    expect((await followTransfers(baseSepolia, owner.address))[0].status).toBe('replaced');
});

test('a failed transfer is shown as failed', async () => {
    const sent = await sendTransfer(baseSepolia, owner, await prepare());
    chain.mined.set(sent.hash, 0);
    expect((await followTransfers(baseSepolia, owner.address))[0].status).toBe('failed');
});
