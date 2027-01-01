/**
 * @jest-environment node
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { CreationStatus } from '../src/shared/storage/types';
import {
    agentIndex,
    base,
    baseSepolia,
    findHistory,
    loadHistory,
    nearMainnet,
    nearTestnet,
    solana,
} from '../src/shared/usdc';
import { firstAccount, usdcIndex } from '../src/popup/popupX/pages/AgentWallet/payers';

const owner = '0x9B99703Ec8AF274074B69C8350E8A397498f6222';
const payer = '0x93be25fe1825dcdbe756d5186b5aed3ad84252d9';
const word = (n: number | string) => (typeof n === 'number' ? n.toString(16) : n.slice(2)).padStart(64, '0');
let stored: Record<string, any>;
let asked: { url: string; method: string; params: any }[];
let head: number;
let logs: any[];
let fail: string;
let replies: Record<string, (params: any) => unknown>;
const log = (block: number, amount: number, hash = 'a', index = 0, [from, to] = [payer, owner]) => ({
    topics: ['0xddf2', `0x${word(from)}`, `0x${word(to)}`],
    data: `0x${word(amount)}`,
    blockNumber: `0x${block.toString(16)}`,
    transactionHash: `0x${hash.repeat(64)}`,
    logIndex: `0x${index}`,
});

beforeEach(() => {
    stored = {};
    asked = [];
    head = 1_000_000;
    logs = [];
    fail = '';
    replies = {
        eth_blockNumber: () => `0x${head.toString(16)}`,
        eth_getBlockByNumber: ([block]) => ({ timestamp: `0x${Number(block).toString(16)}` }),
        eth_getLogs: ([{ fromBlock, toBlock, topics }]) =>
            logs.filter(
                (l) =>
                    Number(l.blockNumber) >= Number(fromBlock) &&
                    Number(l.blockNumber) <= Number(toBlock) &&
                    topics.every((t: string | null, i: number) => !i || !t || t === l.topics[i].toLowerCase())
            ),
    };
    (global as any).chrome = {
        storage: {
            local: {
                get: async (key: string) => JSON.parse(JSON.stringify(key in stored ? { [key]: stored[key] } : {})),
                set: async (value: any) => {
                    stored = { ...stored, ...JSON.parse(JSON.stringify(value)) };
                },
            },
        },
    };
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { locks: { request: (_: string, task: () => unknown) => task() } },
    });
    (global as any).fetch = async (url: string, { body }: { body: string }) => {
        const { method = 'transfers', params, ...rest } = JSON.parse(body);
        asked.push({ url, method, params: params ?? rest });
        if (method === fail) return { json: async () => ({ error: { message: 'request limit reached' } }) };
        const result = replies[method](params ?? rest);
        return { json: async () => (method === 'transfers' ? result : { result }) };
    };
});
/** What arrived and what left are two searches over the same blocks. */
const searches = (out = false) =>
    asked
        .filter(({ method, params }) => method === 'eth_getLogs' && (params[0].topics.length === 2) === out)
        .map(({ params }) => params[0]);

test('a payment that arrived on Base is listed with its sender, amount and time', async () => {
    logs = [log(head - 1000, 10000)];
    const entry = {
        id: `0x${'a'.repeat(64)}:0`,
        hash: `0x${'a'.repeat(64)}`,
        out: false,
        other: payer,
        amount: '10000',
    };
    expect(await findHistory(base, owner)).toEqual([{ ...entry, time: (head - 1000) * 1000 }]);
    expect(await loadHistory(base, owner)).toHaveLength(1);
    const all = searches();
    // No gap and no overlap, never more blocks than the server allows, and only Circle's contract.
    expect(all).toHaveLength(base.logs.pages);
    all.forEach((s, i) => {
        expect(s.address).toBe(base.usdc.contract);
        expect(s.topics[2]).toBe(`0x${word(owner.toLowerCase())}`);
        expect(Number(s.toBlock) - Number(s.fromBlock)).toBeLessThan(base.logs.range);
        if (i) expect(Number(s.fromBlock)).toBe(Number(all[i - 1].toBlock) + 1);
    });
    expect(Number(all[all.length - 1].toBlock)).toBe(head);
    expect(searches(true).map(({ fromBlock }) => fromBlock)).toEqual(all.map(({ fromBlock }) => fromBlock));
    searches(true).forEach(({ topics }) => expect(topics[1]).toBe(`0x${word(owner.toLowerCase())}`));
    expect(new Set(asked.map(({ url }) => url))).toEqual(new Set([base.logs.url]));
});

test('a payment that left is listed too, also when an agent signed it and a shop sent it', async () => {
    logs = [log(head - 1000, 10000, 'a', 0, [owner, payer]), log(head - 900, 7, 'b', 0, [owner, owner])];
    expect(await findHistory(base, owner)).toMatchObject([{ out: true, other: payer, amount: '10000' }]);
});

test('the next search continues where the last one ended, and keeps what was found', async () => {
    logs = [log(head - 1000, 10000)];
    await findHistory(base, owner);
    asked = [];
    head += 200;
    logs.push(log(head - 1, 20000, 'b'));
    expect((await findHistory(base, owner)).map(({ amount }) => amount)).toEqual(['20000', '10000']);
    expect(searches().map(({ fromBlock }) => Number(fromBlock))).toEqual([head - 250]);
});

test('a payment in a block that was replaced disappears again', async () => {
    logs = [log(head - 1, 10000)];
    expect(await findHistory(base, owner)).toHaveLength(1);
    logs = [];
    head += 5;
    expect(await findHistory(base, owner)).toHaveLength(0);
});

test('a payment of nothing, which only places a false address, is not listed', async () => {
    logs = [log(head - 1000, 0), log(head - 900, 5, 'b')];
    expect((await findHistory(base, owner)).map(({ amount }) => amount)).toEqual(['5']);
});

test('two payments in one transaction are both listed', async () => {
    logs = [log(head - 1000, 1), log(head - 1000, 2, 'a', 1)];
    expect(await findHistory(base, owner)).toHaveLength(2);
});

test('a search that failed skips nothing the next time', async () => {
    logs = [log(head - 1000, 10000)];
    fail = 'eth_getLogs';
    await expect(findHistory(base, owner)).rejects.toThrow('busy');
    expect(stored).toEqual({});
    fail = '';
    expect(await findHistory(base, owner)).toHaveLength(1);
});

test('every network and every account has a list of its own', async () => {
    logs = [log(head - 1000, 10000)];
    await findHistory(base, owner);
    expect(await loadHistory(baseSepolia, owner)).toEqual([]);
    expect(await loadHistory(base, payer)).toEqual([]);
});

test('on Solana the change of the balance counts, and no transaction is read twice', async () => {
    const mine = 'FoaqgUeTSLicJyYDGjHgaJi2YgRFTw8PGCfE42zfDeNk';
    const shop = 'ApeG5MxqtV4mnVUojSCB7Y3QakgkeP22ZZ2bovXvoTcm';
    const held = (from: string, amount: string, mint = solana.mint) => ({
        mint,
        owner: from,
        uiTokenAmount: { amount },
    });
    const bodies: Record<string, unknown> = {
        in: { preTokenBalances: [held(shop, '100')], postTokenBalances: [held(shop, '70'), held(mine, '30')] },
        out: {
            preTokenBalances: [held(shop, '70'), held(mine, '30')],
            postTokenBalances: [held(shop, '80'), held(mine, '20')],
        },
        other: { preTokenBalances: [], postTokenBalances: [held(mine, '999', 'another token')] },
    };
    replies.getSignaturesForAddress = () => [
        ...Object.keys(bodies).map((signature) => ({ signature, err: null })),
        { signature: 'failed', err: {} },
    ];
    replies.getTransaction = ([signature]) => ({ blockTime: 7, meta: bodies[signature] });
    const entry = { id: 'in', hash: 'in', out: false, other: shop, amount: '30', time: 7000 };
    const left = { ...entry, id: 'out', hash: 'out', out: true, amount: '10' };
    expect(await findHistory(solana, mine)).toEqual([entry, left]);
    expect(asked.filter(({ method }) => method === 'getTransaction')).toHaveLength(3);
    asked = [];
    expect(await findHistory(solana, mine)).toEqual([entry, left]);
    expect(asked.map(({ method }) => method)).toEqual(['getSignaturesForAddress']);
});

test('on NEAR only official USDC is listed, and the test network asks nobody', async () => {
    const asset = `nep141:${nearMainnet.contract}`;
    const transfer = { block_timestamp: '7000000000', receipt_id: 'r', log_index: 0, other_account_id: 'shop.near' };
    replies.transfers = () => ({
        transfers: [
            { ...transfer, transaction_id: 'one', asset_id: asset, amount: '30' },
            { ...transfer, transaction_id: 'out', receipt_id: 's', asset_id: asset, amount: '-10' },
            { ...transfer, transaction_id: 'two', asset_id: 'nep141:false.near', amount: '999' },
            { ...transfer, transaction_id: 'three', asset_id: asset, amount: '0' },
        ],
    });
    expect(await findHistory(nearMainnet, 'mine')).toEqual([
        { id: 'r:0', hash: 'one', out: false, other: 'shop.near', amount: '30', time: 7000 },
        { id: 's:0', hash: 'out', out: true, other: 'shop.near', amount: '10', time: 7000 },
    ]);
    expect(asked[0].params).toMatchObject({ account_id: 'mine', asset_id: asset });
    asked = [];
    expect(await findHistory(nearTestnet, 'mine')).toEqual([]);
    expect(asked).toEqual([]);
});

test('every Concordium account has USDC accounts of its own, and the first one keeps number 0', async () => {
    const [one, two, three] = [
        '34FABpiTky5AW1t2wk8CgkVDTZxmftSCMjpo8gjJizhuGG5JcJ',
        '4Zp5dxZan67veTANa1cpVK9ReJRSdQfxsBsrp9qJEGsgb2izoP',
        '3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G',
    ];
    const account = (address: string, status = CreationStatus.Confirmed) => ({ address, status } as any);
    const all = [account('rejected', CreationStatus.Rejected), account(one), account(two), account(three)];
    expect(firstAccount(all)).toBe(one);
    expect(await usdcIndex(one, 'main', all)).toBe(0);
    const [second, third] = [await usdcIndex(two, 'main', all), await usdcIndex(three, 'main', all)];
    expect(second).toBe(await agentIndex(two));
    expect(new Set([0, 1, second, third]).size).toBe(4);
    // Becoming an agent changes nothing for them.
    stored.agentWalletUsdcPayersV1 = [{ network: 'main', payer: two, name: 'Claude' }];
    expect(await usdcIndex(two, 'main', all)).toBe(second);
    // An agent never pays from number 0, also if it uses the first account.
    stored.agentWalletUsdcPayersV1 = [{ network: 'main', payer: one, name: 'Claude' }];
    expect(await usdcIndex(one, 'main', all)).toBe(await agentIndex(one));
    expect(await usdcIndex(one, 'other network', all)).toBe(0);
});
