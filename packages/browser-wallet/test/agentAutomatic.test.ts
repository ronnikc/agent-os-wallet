/** @jest-environment node */
import { webcrypto } from 'crypto';
import { AccountAddress, ConcordiumHdWallet } from '@concordium/web-sdk';
import { Cbor, TokenAmount, TokenId } from '@concordium/web-sdk/plt';
import { generateMnemonic, mnemonicToSeedSync } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { mainnet, testnet } from '@shared/constants/networkConfiguration';
import nearVectors from './nearVectors.json';
import vectors from './solanaVectors.json';

const payer = '4inf4g36xDEQmjxDbbkqeHD2HNg9v7dohXUDH5S9en4Th53kxm';
const owner = AccountAddress.fromBuffer(new Uint8Array(32).fill(3).buffer).address;
const shop = '3ybJ66spZ2xdWF3avgxQb2meouYa7mpvMWNPmUnczU8FoF8cGB';
const passcode = 'Test-pass-123!';
const day = 86400000;
const caps = { decimals: 6, per: '3000000', daily: '9000000', total: '20000000', count: 5 };

type Sent = { hash: string; nonce: bigint; amount: bigint; to: string } | { token: string; operations: unknown };
/** The part of a node that the signer talks to. */
const node = {
    sent: [] as Sent[],
    balance: BigInt(100000000),
    fee: BigInt(1000000),
    tokens: [] as unknown[],
    missing: false,
    down: false,
    result: 'transfer' as 'transfer' | 'failed' | 'open' | 'lost',
    genesis: testnet.genesisHash,
};
/** Base Sepolia and XDC Apothem. Everything but the two USDC contracts is a wrong address here. */
const usdc = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const usdcOnXdc = '0xb5AB69F7bBada22B28e79C8FFAECe55eF1c771D4';
const usdcOnMainnet = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const servers: Record<string, string> = {
    'https://sepolia.base.org': usdc,
    'https://rpc.apothem.network': usdcOnXdc,
    'https://mainnet.base.org': usdcOnMainnet,
};
const merchant = '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955';
/** `only` is the one contract and payer where a payment was collected. */
const base = { balance: BigInt(0), used: new Set<string>(), only: '', final: 0, down: false };
const answerBase = (contract: string, method: string, params: { to: string; data: string }[] & string[]) => {
    const hex = (n: bigint | number) => `0x${n.toString(16)}`;
    if (method === 'eth_getBalance') return hex(0);
    if (method === 'eth_getBlockByNumber')
        return {
            number: '0x10',
            hash: `0x${'ef'.repeat(32)}`,
            timestamp: hex(params[0] === 'finalized' ? base.final : 1),
        };
    const [{ to, data }] = params;
    if (method !== 'eth_call' || to !== contract) throw new Error(`unexpected ${method}`);
    if (data.startsWith('0x70a08231')) return hex(base.balance);
    const here = !base.only || base.only === `${to}:${data.slice(34, 74)}`;
    return hex(here && base.used.has(data.slice(-64)) ? 1 : 0);
};
/** NEAR Testnet. The key of the agent remembers the number of its last permission. */
const nearChain = { height: 4000, keys: [] as [number, number][], held: [] as [number, string][], open: true };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const answerNear = (p: any) => {
    const height = p.block_id ?? nearChain.height;
    const last = <T>(list: [number, T][]) => list.filter(([from]) => from <= height).pop()?.[1];
    const bytes = (value: unknown) => ({ result: [...Buffer.from(JSON.stringify(value))] });
    if (p.request_type === 'view_account') return { amount: '1' };
    if (p.request_type === 'view_access_key')
        return nearChain.open
            ? {
                  nonce: last(nearChain.keys),
                  permission: 'FullAccess',
                  block_height: height,
                  block_hash: nearVectors.blockHash,
              }
            : { error: 'access key does not exist while viewing' };
    if (p.method_name === 'ft_balance_of') return bytes(last(nearChain.held) ?? '0');
    const { account_id: account } = JSON.parse(Buffer.from(p.args_base64, 'base64').toString());
    return bytes(account === 'unknown.testnet' ? null : { total: '1' });
};
/** Solana Devnet, where only the holders have an account for USDC. */
const solanaChain = { holders: [] as string[], collected: '' };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const answerSolana = (wire: typeof import('@shared/solana/wire'), method: string, [list]: any[]) => {
    const tokens = solanaChain.holders.map((h) => wire.tokenAccountOf(h, vectors.mint));
    const read = (address: string) => {
        const i = tokens.indexOf(address);
        if (i < 0) return null;
        const data = Buffer.alloc(165);
        data.set(wire.fromBase58(vectors.mint), 0);
        data.set(wire.fromBase58(solanaChain.holders[i]), 32);
        data.writeUInt32LE(50000000, 64);
        data[108] = 1;
        return { owner: wire.tokenProgram, lamports: 1, data: [data.toString('base64'), 'base64'] };
    };
    const found = { signature: 'x', slot: 7, err: null, blockTime: Date.now() / 1000 };
    const answers: Record<string, () => unknown> = {
        getMultipleAccounts: () => ({ value: list.map(read) }),
        getLatestBlockhash: () => ({ value: { blockhash: vectors.blockhash, lastValidBlockHeight: 9 } }),
        getEpochInfo: () => ({ absoluteSlot: 7, blockHeight: 7 }),
        getSignaturesForAddress: () => (solanaChain.collected ? [found] : []),
        getTransaction: () => ({ transaction: [solanaChain.collected, 'base64'] }),
        getBlock: () => ({ blockhash: vectors.blockhash }),
        getBlockTime: () => 1,
    };
    return answers[method]();
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mocked = (value: unknown) => value as any;
const notFound = () => Object.assign(new Error('not found'), { code: 'NOT_FOUND' });

jest.mock('wallet-common-helpers', () => ({
    ...jest.requireActual('wallet-common-helpers'),
    sleep: () =>
        new Promise((resolve) => {
            setTimeout(resolve, 5);
        }),
}));
jest.mock('@concordium/web-sdk', () => {
    const sdk = jest.requireActual('@concordium/web-sdk');
    class ConcordiumGRPCWebClient {
        check = () => {
            if (node.down) throw new Error('offline');
        };

        getConsensusStatus = async () => ({ genesisBlock: node.genesis, lastFinalizedBlock: 'cd'.repeat(32) });

        getBlockInfo = async () => ({ blockSlotTime: new Date() });

        getBlockChainParameters = async () => this.check();

        getNextAccountNonce = async () => ({ nonce: { value: BigInt(node.sent.length + 1) } });

        getAccountInfo = async (address: AccountAddress.Type) => {
            if (address.address === shop && node.missing) throw notFound();
            return { accountAvailableBalance: sdk.CcdAmount.fromMicroCcd(node.balance), accountTokens: node.tokens };
        };

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        sendAccountTransaction = async (transaction: any, signature: any) => {
            const { tokenId, operations } = transaction.payload;
            if (tokenId) {
                node.sent.push({ token: tokenId.toString(), operations });
                return true;
            }
            node.sent.push({
                hash: sdk.getAccountTransactionHash(transaction, signature),
                nonce: transaction.header.nonce.value,
                amount: transaction.payload.amount.microCcdAmount,
                to: transaction.payload.toAddress.address,
            });
            if (node.result === 'lost') throw new Error('connection lost');
            return true;
        };

        getBlockItemStatus = async () => {
            if (node.result === 'open') return { status: 'received' };
            const transactionType = node.result === 'failed' ? 'failed' : 'transfer';
            const summary = { type: 'accountTransaction', transactionType };
            return { status: 'finalized', outcome: { blockHash: 'cd'.repeat(32), summary } };
        };
    }
    return {
        ...sdk,
        ConcordiumGRPCWebClient,
        convertEnergyToMicroCcd: () => sdk.CcdAmount.fromMicroCcd(node.fee),
    };
});

/** The real companion, in this process, with its journal in memory. */
function companion() {
    // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
    const { seats } = require('../agent-companion/live-seats.cjs');
    const disk = new Map<string, string>();
    const open = () =>
        seats({
            labels: { codex: 'Codex' },
            client: 'did:key:z',
            names: () => Array.from(disk.keys()).filter((name) => name !== 'main'),
            load: (name: string) => JSON.parse(disk.get(name) ?? 'null'),
            save: (s: unknown, name: string) => disk.set(name, JSON.stringify(s)),
        });
    let app = open();
    return {
        reachable: true,
        dispatch: (request: unknown) =>
            app.dispatch(request).then(
                (result: unknown) => ({ result }),
                (e: Error) => ({ error: e.message })
            ),
        /** Another program rewrites the journal and restarts the companion. */
        rewrite(edit: (journal: Record<string, unknown>) => void) {
            const journal = JSON.parse(disk.get('main') as string);
            edit(journal);
            disk.set('main', JSON.stringify(journal));
            app = open();
        },
    };
}

describe('automatic agent payments', () => {
    const { chrome } = mocked(global);
    let app: ReturnType<typeof companion>;
    let store: Record<string, unknown>;
    let windows: string[];
    let badge: string;
    let live: typeof import('@popup/popupX/pages/AgentWallet/live');
    let memory: typeof import('@background/memory-store');
    let ask: (request: unknown) => Promise<{ active: boolean; ended?: string; error?: string }>;
    let key: string;
    let encrypted: unknown;
    let seed: string;
    let epoch: number;

    beforeAll(async () => {
        Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
        const { encrypt } = await import('@shared/utils/crypto');
        const phrase = generateMnemonic(wordlist, 256);
        encrypted = await encrypt(phrase, passcode);
        seed = Buffer.from(mnemonicToSeedSync(phrase)).toString('hex');
        key = ConcordiumHdWallet.fromHex(seed, 'Testnet').getAccountSigningKey(0, 0, 1).toString('hex');
    });
    const agent = async (op: string, args: unknown = {}, name = 'main') =>
        app.dispatch({ role: 'agent', agent: name, op, args });
    const buy = async (order: string, amount = '2000000', asset = 'CCD', payTo = shop) => {
        const { result, error } = await agent('propose_payment', {
            order,
            origin: 'https://shop.example',
            payTo,
            asset,
            amount,
        });
        if (error) throw new Error(error);
        return result.id as string;
    };
    const status = async (id: string) => (await agent('payment_status', { id })).result;
    async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> {
        for (let i = 0; ; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            const value = await read();
            if (done(value) || i > 400) return value;
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => {
                setTimeout(resolve, 5);
            });
        }
    }
    const settled = (id: string) =>
        until(
            () => status(id),
            (o) => !['pending', 'approved', 'submitted'].includes(o.status)
        );
    const ends = () =>
        until(
            () => ask({ action: 'status', agent: 'local:main' }),
            (s) => !s.active
        );
    const grant = (rules = {}) => ({
        name: 'Claude',
        payer,
        network: node.genesis,
        client: 'did:key:z',
        rules: { assets: { CCD: caps }, recipients: [shop], expires: Date.now() + day, automatic: true, ...rules },
    });
    async function allow(rules = {}) {
        ({ epoch } = await live.callCompanion('local:main', 'configure', { epoch, profile: grant(rules) }));
    }

    beforeEach(async () => {
        jest.resetModules();
        Object.assign(node, { sent: [], balance: BigInt(100000000), fee: BigInt(1000000), missing: false, tokens: [] });
        Object.assign(node, { down: false, result: 'transfer', genesis: testnet.genesisHash });
        app = companion();
        windows = ['SIDE_PANEL'];
        const credential = (address: string, credNumber: number) => ({
            address,
            credNumber,
            identityIndex: 0,
            providerIndex: 0,
            status: 'confirmed',
        });
        store = {
            seedPhrase: encrypted,
            networkConfiguration: testnet,
            identities: { [testnet.genesisHash]: [{ index: 0, providerIndex: 0, status: 'confirmed' }] },
            credentials: { [testnet.genesisHash]: [credential(owner, 0), credential(payer, 1)] },
            // The agent of an earlier version keeps its second USDC account.
            usdcFirstAgentV1: payer,
        };
        const area = {
            // Chrome stores copies.
            get: async (name: string) => JSON.parse(JSON.stringify(name in store ? { [name]: store[name] } : {})),
            set: async (value: Record<string, unknown>) => {
                store = { ...store, ...JSON.parse(JSON.stringify(value)) };
            },
            remove: async (name: string) => {
                delete store[name];
            },
        };
        const send = async (message: Record<string, unknown>) => {
            if (!app.reachable) throw new Error('no host');
            return app.dispatch({ role: 'wallet', ...message });
        };
        const connectNative = () => {
            const listeners: ((reply: unknown) => void)[] = [];
            const gone: (() => void)[] = [];
            return {
                onMessage: { addListener: (f: (reply: unknown) => void) => listeners.push(f) },
                onDisconnect: { addListener: (f: () => void) => gone.push(f) },
                postMessage: (message: Record<string, unknown>) =>
                    send(message).then(
                        (reply) => listeners.forEach((f) => f(reply)),
                        () => gone.forEach((f) => f())
                    ),
                disconnect: () => undefined,
            };
        };
        mocked(global).chrome = {
            storage: { local: area, session: area },
            action: {
                setBadgeText: ({ text }: { text: string }) => {
                    badge = text;
                },
            },
            runtime: {
                sendNativeMessage: (_: string, message: Record<string, unknown>) => send(message),
                connectNative,
                getContexts: async ({ contextTypes }: { contextTypes: string[] }) =>
                    windows.filter((w) => contextTypes.includes(w)),
            },
        };
        const queues: Record<string, Promise<unknown>> = {};
        const request = (name: string, task: () => Promise<unknown>) => {
            const next = (queues[name] ?? Promise.resolve()).then(task);
            queues[name] = next.catch(() => undefined);
            return next;
        };
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request } } });
        live = await import('@popup/popupX/pages/AgentWallet/live');
        memory = await import('@background/memory-store');
        const { default: handler } = await import('@background/agent-wallet');
        ask = (payload) =>
            new Promise((resolve) => {
                handler(mocked({ payload }), mocked({}), resolve);
            });
        Object.assign(base, { balance: BigInt(50000000), used: new Set(), only: '', final: 0, down: false });
        globalThis.fetch = jest.fn(async (url, init) => {
            if (url === 'https://api.devnet.solana.com') {
                const { method, params } = JSON.parse(String(init?.body));
                const result = answerSolana(await import('@shared/solana/wire'), method, params);
                return { json: async () => ({ result }) } as Response;
            }
            if (/^https:\/\/(archival-)?rpc\.testnet\.fastnear\.com$/.test(String(url)))
                return {
                    json: async () => ({ result: answerNear(JSON.parse(String(init?.body)).params) }),
                } as Response;
            const contract = servers[String(url)];
            if (base.down || !contract) throw new Error('offline');
            const { method, params } = JSON.parse(String(init?.body));
            return { json: async () => ({ result: answerBase(contract, method, params) }) } as Response;
        });
        ({ epoch } = await live.callCompanion('local:main', 'pair'));
        await allow();
    });
    afterEach(async () => {
        await ask({ action: 'stop', agent: 'local:main' });
        mocked(global).chrome = chrome;
    });
    const turnOn = async () =>
        expect(await ask({ action: 'start', agent: 'local:main', passcode })).toMatchObject({ active: true });

    test('pays within the limits without a click, and only after the owner turned it on', async () => {
        const id = await buy('one');
        expect((await status(id)).status).toBe('pending');
        expect(await ask({ action: 'verify', passcode: 'wrong' })).toEqual({
            active: false,
            error: 'Incorrect passcode.',
        });
        expect((await ask({ action: 'start', agent: 'local:main', passcode: 'wrong' })).active).toBe(false);
        await turnOn();
        expect(badge).toBe('AUTO');
        const paid = await settled(id);
        expect(paid).toMatchObject({ status: 'finalized', networkFee: '1000000' });
        expect(node.sent).toEqual([{ hash: paid.transaction, nonce: BigInt(1), amount: BigInt(2000000), to: shop }]);
        const second = await settled(await buy('two'));
        expect(second.status).toBe('finalized');
        expect(node.sent[1]).toMatchObject({ nonce: BigInt(2) });
        // Asking again for a paid order returns the same payment.
        expect((await status(await buy('one'))).transaction).toBe(paid.transaction);
        expect(node.sent).toHaveLength(2);
        // The key is in no storage.
        expect(JSON.stringify(store)).not.toContain(key);
    });

    test('two agents pay at once, each from its own account, within its own limits', async () => {
        const codex = 'local:codex';
        await agent('connect', { app: 'Codex' }, 'codex');
        expect(await live.findRequests()).toEqual([{ id: codex, requested: 'Codex', connected: false }]);
        const second = { ...grant({ recipients: [payer] }), name: 'Codex', payer: owner };
        const pairing = await live.callCompanion(codex, 'pair');
        const configure = (profile: object) =>
            live.callCompanion(codex, 'configure', { epoch: pairing.epoch, profile });
        // One account pays for one agent, also if the address is written in another way.
        const { address } = AccountAddress.getAlias(AccountAddress.fromBase58(payer), 7);
        await expect(configure({ ...second, payer })).rejects.toThrow('Claude already pays from this account');
        await expect(configure({ ...second, payer: address })).rejects.toThrow('already pays from this account');
        await configure(second);
        expect((await live.loadAgents()).map(({ id }) => id)).toEqual(['local:main', codex]);

        await turnOn();
        expect(await ask({ action: 'status', agent: codex })).toMatchObject({ active: false });
        expect(await ask({ action: 'start', agent: codex, passcode })).toMatchObject({ active: true });
        const order = { order: 'one', origin: 'https://shop.example', payTo: payer, asset: 'CCD', amount: '3000000' };
        const [first, { result }] = await Promise.all([buy('one'), agent('propose_payment', order, 'codex')]);
        expect((await settled(first)).status).toBe('finalized');
        const other = async () => (await agent('payment_status', { id: result.id }, 'codex')).result;
        expect((await until(other, (o) => o.status === 'finalized')).status).toBe('finalized');
        expect(
            mocked(node.sent)
                .map(({ to, amount }: { to: string; amount: bigint }) => [to, amount])
                .sort()
        ).toEqual(
            [
                [shop, BigInt(2000000)],
                [payer, BigInt(3000000)],
            ].sort()
        );
        const books = mocked(store.agentWalletAutomaticV1);
        expect(books[`${testnet.genesisHash}:${payer}`]).toMatchObject([{ amount: '2000000' }]);
        expect(books[`${testnet.genesisHash}:${owner}`]).toMatchObject([{ amount: '3000000' }]);

        // Pausing one leaves the other one running.
        await live.callCompanion(codex, 'lock');
        await until(
            () => ask({ action: 'status', agent: codex }),
            (s) => !s.active
        );
        expect(badge).toBe('AUTO');
        expect((await settled(await buy('two'))).status).toBe('finalized');
        await live.callCompanion('local:main', 'lock');
        await ends();
        expect(badge).toBe('');
        await live.callCompanion(codex, 'revoke', { epoch: (await live.callCompanion(codex, 'status')).epoch });
        expect((await live.loadAgents()).map(({ id }) => id)).toEqual(['local:main']);
    });

    test('the agent of an earlier version stays connected, with its limits and its USDC accounts', async () => {
        const [{ id, ...old }] = mocked(store.agentWalletAgentsV1);
        delete store.agentWalletAgentsV1;
        delete store.usdcFirstAgentV1;
        store.agentWalletConnectionV1 = { ...old, relay: false };
        const [one, two] = await Promise.all([live.loadAgents(), live.loadAgents()]);
        expect([one, two]).toEqual([[{ ...old, id }], [{ ...old, id }]]);
        expect(store.agentWalletConnectionV1).toBeUndefined();
        expect((await live.callCompanion('local:main', 'status')).grant?.name).toBe('Claude');
        const { agentIndex } = await import('@shared/usdc');
        expect(await agentIndex(payer)).toBe(1);
        // Every other agent gets a number that follows from its account, never the one of the owner.
        const index = await agentIndex(owner);
        expect(index).toBe(await agentIndex(owner));
        expect(index).toBeGreaterThan(1000000);
        expect(index).toBeLessThan(2 ** 31);
        expect(await agentIndex(shop)).not.toBe(index);
        // The same for an agent behind a relay.
        store.agentWalletConnectionV1 = { ...old, relay: true };
        expect((await live.loadAgents()).map((a) => a.id)).toEqual(['relay:main']);
    });

    test('pays any account if the owner allowed that, and still only within the limits', async () => {
        await allow({ recipients: null });
        await turnOn();
        expect((await settled(await buy('one', '2000000', 'CCD', owner))).status).toBe('finalized');
        expect(node.sent).toMatchObject([{ to: owner, amount: BigInt(2000000) }]);
        await expect(buy('two', '3000001', 'CCD', owner)).rejects.toThrow();
        node.fee = BigInt(7000000);
        expect(await settled(await buy('three', '2000000', 'CCD', owner))).toMatchObject({
            reason: 'network_fee_over_limit',
        });
        expect(node.sent).toHaveLength(1);
    });

    test('the network fee counts, and the limit refuses what does not fit', async () => {
        node.fee = BigInt(3000000);
        await turnOn();
        expect((await settled(await buy('one'))).status).toBe('finalized');
        // The fee rises after the wallet reported it. The exact one counts.
        node.fee = BigInt(3500000);
        const refused = await settled(await buy('two', '1000000'));
        expect(refused).toMatchObject({ status: 'declined', reason: 'network_fee_over_limit' });
        expect(node.sent).toHaveLength(1);
        // It continues with a payment that fits.
        node.fee = BigInt(3000000);
        expect((await settled(await buy('three', '1000000'))).status).toBe('finalized');
    });

    test('pays a token within its own limits, and the fee within the CCD limits', async () => {
        const euro = { decimals: 2, per: '500', daily: '800', total: '1000', count: 5 };
        node.fee = BigInt(4000000);
        node.tokens = [{ id: TokenId.fromString('EURX'), state: { balance: TokenAmount.create(BigInt(700), 2) } }];
        await allow({ assets: { CCD: caps, EURX: euro } });
        await turnOn();
        expect((await settled(await buy('one', '500', 'EURX'))).status).toBe('finalized');
        expect(node.sent).toHaveLength(1);
        const [sent] = node.sent as { token: string; operations: Cbor.Type }[];
        expect(sent.token).toBe('EURX');
        const [{ transfer }] = mocked(Cbor.decode(sent.operations, 'TokenOperation[]'));
        expect(transfer.amount.toString()).toBe('5.00');
        expect(transfer.recipient.address.address).toBe(shop);
        await expect(buy('two', '400', 'EURX')).rejects.toThrow('over_limit');
        // Two fees fit in the 9 CCD of today, a third does not.
        expect((await settled(await buy('three', '100', 'EURX'))).status).toBe('finalized');
        await expect(buy('four', '100', 'EURX')).rejects.toThrow('network_fee_over_limit');
        expect(node.sent).toHaveLength(2);
    });

    test('tells the agent the network fee and the largest payment that fits with it', async () => {
        node.fee = BigInt(7000000);
        await turnOn();
        const read = async () => (await agent('get_budget')).result.assets[0];
        const budget = await until(read, (b) => Boolean(b.networkFee));
        expect(budget).toMatchObject({ leftToday: '9000000', networkFee: '7000000', largestPaymentNow: '2000000' });
        await expect(buy('one', '2000001')).rejects.toThrow('network_fee_over_limit');
        expect((await settled(await buy('one', '2000000'))).status).toBe('finalized');
        expect(await read()).toMatchObject({ leftToday: '0', largestPaymentNow: '0' });
    });

    test('still pays and refuses with a companion from before the fee was reported', async () => {
        const { dispatch } = app;
        app.dispatch = async (request) => {
            const { op, args } = mocked(request);
            if (op === 'fees') return { error: 'stale_review' };
            if (args?.reason === 'network_fee_over_limit') return { error: 'invalid_reason' };
            return dispatch(request);
        };
        await turnOn();
        expect((await settled(await buy('one'))).status).toBe('finalized');
        node.fee = BigInt(7000000);
        expect(await settled(await buy('two'))).toMatchObject({ status: 'declined', reason: 'over_limit' });
        expect(await ask({ action: 'status', agent: 'local:main' })).toMatchObject({ active: true });
        expect(node.sent).toHaveLength(1);
    });

    test('a rewritten companion journal cannot raise what the wallet spends', async () => {
        await turnOn();
        // Forget everything that was spent, again and again.
        for (let i = 0; i < 6; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            await settled(await buy(`order-${i}`));
            app.rewrite((journal) => Object.assign(journal, { accounts: {}, orders: {} }));
        }
        // Three times 2 CCD and a fee of 1 CCD fill the daily limit of 9 CCD.
        expect(node.sent).toHaveLength(3);
        // The same order is never paid twice either.
        expect(await settled(await buy('order-0'))).toMatchObject({ status: 'declined' });
        expect(node.sent).toHaveLength(3);
    });

    test('a false expiry or hash cannot win back the limit of a payment that was sent', async () => {
        node.result = 'open';
        await turnOn();
        const id = await buy('one');
        await until(
            () => node.sent.length,
            (n) => n === 1
        );
        const spent = () => mocked(store.agentWalletAutomaticV1)[`${testnet.genesisHash}:${payer}`][0];
        await ask({ action: 'stop', agent: 'local:main' });
        const change = (order: Record<string, unknown>) =>
            app.rewrite((journal) => {
                Object.assign(mocked(journal.orders)[id], order);
                const books = Object.values(mocked(journal.accounts))[0];
                Object.assign(mocked(books).CCD, { spent: '19000000', today: '9000000' });
            });
        change({ status: 'submitted', hash: 'ab'.repeat(32) });
        node.result = 'failed';
        const { orders } = await live.callCompanion('local:main', 'status');
        const { ConcordiumGRPCWebClient } = await import('@concordium/web-sdk');
        await live.settle('local:main', new ConcordiumGRPCWebClient('', 0), orders[0]);
        expect(spent()).toMatchObject({ amount: '2000000', fee: '1000000' });
        change({ status: 'approved', hash: undefined, expiry: undefined });
        await live.release('local:main', (await live.callCompanion('local:main', 'status')).orders[0]);
        expect(spent()).toMatchObject({ amount: '2000000', fee: '1000000' });
    });

    test('changed permissions stop everything', async () => {
        await turnOn();
        app.rewrite((journal) => {
            mocked(journal.grant).rules.recipients = [owner];
        });
        await agent('propose_payment', {
            order: 'x',
            origin: 'https://shop.example',
            payTo: owner,
            asset: 'CCD',
            amount: '1',
        });
        expect((await ends()).ended).toContain('changed outside');
        expect(node.sent).toHaveLength(0);
        expect(badge).toBe('');
    });

    test('pause, a new network, the end date and a manual grant end the session', async () => {
        await turnOn();
        await live.callCompanion('local:main', 'lock');
        expect((await ends()).ended).toContain('changed');
        expect((await ask({ action: 'start', agent: 'local:main', passcode })).error).toContain('not allowed');
        ({ epoch } = await live.callCompanion('local:main', 'status'));
        await allow({ expires: Date.now() + 300 });
        await turnOn();
        expect((await ends()).ended).toContain('ended');
        ({ epoch } = await live.callCompanion('local:main', 'status'));
        await allow();
        await turnOn();
        store.networkConfiguration = mainnet;
        expect((await ends()).ended).toContain('another network');
        expect((await ask({ action: 'start', agent: 'local:main', passcode })).error).toContain('another network');
        store.networkConfiguration = testnet;
        await allow({ automatic: false });
        expect((await ask({ action: 'start', agent: 'local:main', passcode })).error).toContain('not allowed');
        await allow();
        mocked(store.credentials)[testnet.genesisHash].shift();
        expect((await ask({ action: 'start', agent: 'local:main', passcode })).error).toContain('separate account');
    });

    test('a stop between the reservation and the signature sends nothing', async () => {
        await turnOn();
        const { dispatch } = app;
        app.dispatch = async (request) => {
            const reply = await dispatch(request);
            if (mocked(request).op === 'claim') await ask({ action: 'stop', agent: 'local:main' });
            return reply;
        };
        const id = await buy('one');
        expect(await settled(id)).toMatchObject({ status: 'failed', reason: 'not_signed' });
        expect(node.sent).toHaveLength(0);
        expect((await agent('get_budget')).result.assets[0].leftToday).toBe('9000000');
    });

    test('refuses what cannot succeed and waits for a node that is down', async () => {
        node.balance = BigInt(2500000);
        await turnOn();
        expect(await settled(await buy('poor'))).toMatchObject({ status: 'declined', reason: 'insufficient_funds' });
        node.balance = BigInt(100000000);
        node.missing = true;
        expect(await settled(await buy('ghost'))).toMatchObject({ status: 'declined', reason: 'unknown_recipient' });
        node.missing = false;
        node.down = true;
        const id = await buy('later');
        await new Promise((resolve) => {
            setTimeout(resolve, 100);
        });
        expect((await status(id)).status).toBe('pending');
        node.down = false;
        expect((await settled(id)).status).toBe('finalized');
        expect(node.sent).toHaveLength(1);
    });

    test('a lost reply is settled from the chain and never sent again', async () => {
        node.result = 'lost';
        await turnOn();
        expect((await settled(await buy('lost'))).status).toBe('finalized');
        node.result = 'failed';
        expect(await settled(await buy('rejected'))).toMatchObject({ status: 'failed', reason: 'rejected' });
        expect(node.sent).toHaveLength(2);
        // The rejected payment still cost its fee: 9 − 2 − 1 − 1.
        expect((await agent('get_budget')).result.assets[0].leftToday).toBe('5000000');
    });

    test('a companion that was away for a moment does not end the session', async () => {
        await turnOn();
        app.reachable = false;
        await new Promise((resolve) => {
            setTimeout(resolve, 60);
        });
        app.reachable = true;
        expect((await settled(await buy('back'))).status).toBe('finalized');
    });

    test('forgets the passcode after the wallet was closed, and keeps paying', async () => {
        const store30 = memory.memoryStoreAccess(memory.MemoryStoreKeys.Passcode);
        store30.set(passcode);
        await turnOn();
        windows = [];
        const now = Date.now();
        const clock = jest.spyOn(Date, 'now');
        clock.mockReturnValue(now + 20000);
        await new Promise((resolve) => {
            setTimeout(resolve, 60);
        });
        expect(store30.get()).toBe(passcode);
        clock.mockReturnValue(now + 31000);
        expect(
            await until(
                () => store30.get(),
                (v) => !v
            )
        ).toBe('');
        expect((await settled(await buy('closed'))).status).toBe('finalized');
        clock.mockRestore();
    });

    describe('in USDC', () => {
        const dollars = { decimals: 6, per: '1000000', daily: '2500000', total: '9000000', count: 9 };
        const offer = {
            scheme: 'exact',
            network: 'eip155:84532',
            asset: usdc,
            amount: '1000000',
            payTo: merchant,
            maxTimeoutSeconds: 300,
            extra: { name: 'USDC', version: '2' },
        };
        let evm: typeof import('@shared/evm/signing');
        let account: import('@shared/evm/signing').EvmAccount;
        const allowUsdc = async (rules = {}, from = account.address) => {
            const profile = { ...grant({ assets: { 'base:USDC': dollars }, recipients: null, ...rules }), base: from };
            ({ epoch } = await live.callCompanion('local:main', 'configure', { epoch, profile }));
        };
        const order = async (name: string, change = {}) => {
            const price = {
                x402Version: 2,
                resource: { url: 'https://api.example/a' },
                accepts: [{ ...offer, ...change }],
            };
            const { result, error } = await agent('pay_x402', {
                order: name,
                payment_required: Buffer.from(JSON.stringify(price)).toString('base64'),
            });
            if (error) throw new Error(error);
            return result.id as string;
        };
        const answered = (id: string) =>
            until(
                () => status(id),
                (o) => !['pending', 'approved'].includes(o.status)
            );
        const open = (header: string) => JSON.parse(Buffer.from(header, 'base64').toString());
        const nonceOf = (header: string) => open(header).payload.authorization.nonce.slice(2);
        beforeEach(async () => {
            evm = await import('@shared/evm/signing');
            account = evm.deriveEvmAccount(seed, 1);
            await allowUsdc();
        });

        test('the agent gets a signed payment for exactly the price, and it is paid once the shop collected it', async () => {
            await turnOn();
            const id = await order('one');
            const signed = await answered(id);
            expect(signed.status).toBe('submitted');
            const payment = open(signed.payment_signature);
            const { authorization, signature } = payment.payload;
            expect(payment).toMatchObject({
                x402Version: 2,
                accepted: offer,
                resource: { url: 'https://api.example/a' },
            });
            expect(authorization).toMatchObject({ from: account.address, to: merchant, value: '1000000' });
            const lasts = Number(authorization.validBefore) - Date.now() / 1000;
            expect(lasts).toBeGreaterThan(280);
            expect(lasts).toBeLessThanOrEqual(300);
            // The signature is the one of the agent account for this text.
            const domain = { name: 'USDC', version: '2', chainId: 84532, contract: usdc };
            expect(signature).toBe(evm.signAuthorization(domain, authorization, account.privateKey));
            // Not paid until the contract says so.
            expect((await status(id)).status).toBe('submitted');
            base.used.add(nonceOf(signed.payment_signature));
            expect((await settled(id)).status).toBe('finalized');
            expect(node.sent).toHaveLength(0);
            // No key is in any storage, and none goes to the agent.
            const secret = evm.toHex(account.privateKey).slice(2);
            expect(JSON.stringify(store) + JSON.stringify(signed)).not.toContain(secret);
        });

        test('what is signed counts as spent, also while the shop has not collected it', async () => {
            await turnOn();
            const first = await answered(await order('one'));
            const second = await answered(await order('two'));
            expect(nonceOf(first.payment_signature)).not.toBe(nonceOf(second.payment_signature));
            await expect(order('three')).rejects.toThrow('over_limit');
            // The same order again returns the same payment.
            expect((await status(await order('one'))).payment_signature).toBe(first.payment_signature);
        });

        test('a hostile journal cannot raise the limits or change the payment', async () => {
            await turnOn();
            await answered(await order('one'));
            await answered(await order('two'));
            await ask({ action: 'stop', agent: 'local:main' });
            // It claims that nothing was spent, and that every earlier payment was given back.
            app.rewrite((j) => {
                const accounts = Object.values(j.accounts as Record<string, Record<string, unknown>>);
                accounts.forEach((books) => Reflect.deleteProperty(books, 'base:USDC'));
                Object.assign(j, { orders: {} });
            });
            await turnOn();
            expect(await answered(await order('three'))).toMatchObject({ status: 'declined', reason: 'over_limit' });
        });

        test.each([
            ['another recipient', { payTo: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' }],
            ['a higher amount', { amount: '900000' }],
            ['a false token', { asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7f' }],
            ['another network', { network: 'eip155:8453' }],
            ['another name', { extra: { name: 'USD Coin', version: '2' } }],
        ])('the wallet checks the price itself: %s', async (_, change) => {
            const id = await order('one', { amount: '500000' });
            app.rewrite((j) => {
                const [o] = Object.values(j.orders as Record<string, { offer: { accepted: object } }>);
                Object.assign(o.offer.accepted, change);
            });
            await turnOn();
            await new Promise((resolve) => {
                setTimeout(resolve, 120);
            });
            expect(await status(id)).toMatchObject({ status: 'pending' });
            expect((await status(id)).payment_signature).toBeUndefined();
        });

        test('it comes back only after a final block proves that it expired unused', async () => {
            await turnOn();
            const id = await order('one');
            const signed = await answered(id);
            const { validBefore } = open(signed.payment_signature).payload.authorization;
            base.final = Number(validBefore) + 30;
            const wait = () =>
                new Promise((resolve) => {
                    setTimeout(resolve, 80);
                });
            await wait();
            expect((await status(id)).status).toBe('submitted');
            // A server that does not answer proves nothing.
            base.down = true;
            base.final = Number(validBefore) + 120;
            await wait();
            expect((await status(id)).status).toBe('submitted');
            base.down = false;
            expect(await settled(id)).toMatchObject({ status: 'failed', reason: 'not_included' });
            expect((await answered(await order('two'))).status).toBe('submitted');
            expect((await answered(await order('three'))).status).toBe('submitted');
        });

        test('on Mainnet only real USDC counts, signed with the name of that contract', async () => {
            const real = {
                network: 'eip155:8453',
                asset: usdcOnMainnet,
                extra: { name: 'USD Coin', version: '2' },
            };
            await expect(order('zero', real)).rejects.toThrow('unsupported_offer');
            node.genesis = mainnet.genesisHash;
            store.networkConfiguration = mainnet;
            ['identities', 'credentials'].forEach((name) => {
                store[name] = { [mainnet.genesisHash]: mocked(store[name])[testnet.genesisHash] };
            });
            // An agent never moves from test money to real money. It connects again, and the owner sets new limits.
            await expect(allowUsdc()).rejects.toThrow('revoke first');
            await live.callCompanion('local:main', 'revoke', { epoch });
            ({ epoch } = await live.callCompanion('local:main', 'pair'));
            await allowUsdc();
            await turnOn();
            await expect(order('zero')).rejects.toThrow('unsupported_offer');
            await expect(order('zero', { ...real, extra: offer.extra })).rejects.toThrow('unsupported_offer');
            const id = await order('one', real);
            const signed = await answered(id);
            expect(signed).toMatchObject({ status: 'submitted', network: 'eip155:8453', asset: 'base:USDC' });
            const { authorization, signature } = open(signed.payment_signature).payload;
            const domain = { name: 'USD Coin', version: '2', chainId: 8453, contract: usdcOnMainnet };
            expect(signature).toBe(evm.signAuthorization(domain, authorization, account.privateKey));
            await answered(await order('two', real));
            await expect(order('three', real)).rejects.toThrow('over_limit');
            base.used.add(nonceOf(signed.payment_signature));
            expect((await settled(id)).status).toBe('finalized');
        });

        test('a payment on XDC is signed for XDC, within limits of its own', async () => {
            await allowUsdc({ assets: { 'base:USDC': dollars, 'xdc:USDC': { ...dollars, daily: '1000000' } } });
            await turnOn();
            const xdc = { network: 'eip155:51', asset: usdcOnXdc };
            const id = await order('one', xdc);
            const signed = await answered(id);
            expect(signed).toMatchObject({ status: 'submitted', network: 'eip155:51', asset: 'xdc:USDC' });
            const { authorization, signature } = open(signed.payment_signature).payload;
            const domain = { name: 'USDC', version: '2', chainId: 51, contract: usdcOnXdc };
            expect(signature).toBe(evm.signAuthorization(domain, authorization, account.privateKey));
            await expect(order('two', xdc)).rejects.toThrow('over_limit');
            expect((await answered(await order('three'))).network).toBe('eip155:84532');
            base.used.add(nonceOf(signed.payment_signature));
            expect((await settled(id)).status).toBe('finalized');
        });

        test('a payment on Solana comes from its own account, and is paid once the shop collected it', async () => {
            const wire = await import('@shared/solana/wire');
            const { address, privateKey } = wire.deriveSolanaAccount(seed, 1);
            const solana = { 'sol:USDC': dollars };
            const profile = { ...grant({ assets: solana, recipients: null }), sol: merchant };
            const save = async (change: object) => {
                ({ epoch } = await live.callCompanion('local:main', 'configure', {
                    epoch,
                    profile: { ...profile, ...change },
                }));
            };
            await save({ sol: vectors.accounts[0] });
            expect(await ask({ action: 'start', agent: 'local:main', passcode })).toMatchObject({ active: false });
            await save({ sol: address });
            await turnOn();
            const extra = { feePayer: vectors.transactions[0].feePayer, memo: 'order 7' };
            const change = { network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', asset: vectors.mint, extra };
            // The address of the shop is valid, but it has no account for USDC.
            const [, unknown, shopAddress] = vectors.accounts;
            solanaChain.holders = [address, shopAddress];
            const missing = await answered(await order('zero', { ...change, payTo: unknown }));
            expect(missing).toMatchObject({ status: 'declined', reason: 'unknown_recipient' });
            const id = await order('one', { ...change, payTo: shopAddress });
            const signed = await answered(id);
            expect(signed).toMatchObject({ status: 'submitted', asset: 'sol:USDC' });
            const { payload, accepted } = open(signed.payment_signature);
            expect(accepted.extra).toEqual(extra);
            const message = wire.messageOf(payload.transaction);
            const expected = (memo: string, units: number) =>
                wire.transferMessage({
                    feePayer: extra.feePayer,
                    from: address,
                    to: shopAddress,
                    mint: vectors.mint,
                    amount: BigInt(1000000),
                    decimals: 6,
                    blockhash: vectors.blockhash,
                    memo,
                    units,
                    microLamportsPerUnit: BigInt(1),
                });
            // Some services accept no more than this for a simple payment.
            expect(message).toEqual(expected('order 7', 60000));
            expect(wire.signMessage(message, { address, privateKey }).raw).toBe(payload.transaction);
            expect((await status(id)).status).toBe('submitted');
            solanaChain.collected = payload.transaction;
            expect((await settled(id)).status).toBe('finalized');
            // Other letters need far more, so a payment with them asks for more.
            const long = await order('two', { ...change, payTo: shopAddress, extra: { ...extra, memo: '字' } });
            const other = open((await answered(long)).payment_signature).payload.transaction;
            expect(wire.messageOf(other)).toEqual(expected('字', 400000));
            expect(JSON.stringify(store)).not.toContain(Buffer.from(privateKey).toString('hex'));
        }, 20000);

        test('payments on NEAR come one at a time, and are paid once the shop used the permission', async () => {
            const wire = await import('@shared/near/wire');
            const own = wire.deriveNearAccount(seed, 1);
            const profile = { ...grant({ assets: { 'near:USDC': dollars }, recipients: null }), near: own.address };
            ({ epoch } = await live.callCompanion('local:main', 'configure', { epoch, profile }));
            await turnOn();
            Object.assign(nearChain, { height: 4000, keys: [[1, 7]], held: [[1, '50000000']], open: false });
            const change = { network: 'near:testnet', asset: nearVectors.contract, payTo: 'shop.testnet', extra: {} };
            expect(await answered(await order('closed', change))).toMatchObject({ reason: 'insufficient_funds' });
            nearChain.open = true;
            const unknown = await order('zero', { ...change, payTo: 'unknown.testnet' });
            expect(await answered(unknown)).toMatchObject({ status: 'declined', reason: 'unknown_recipient' });
            const id = await order('one', change);
            const signed = await answered(id);
            const raw = open(signed.payment_signature).payload.signedDelegateAction;
            const { nonce, lastBlock } = wire.readDelegate(raw);
            // The shop allows 300 seconds. One second counts as one block, and servers can be a little apart.
            expect(lastBlock).toBe(4297);
            expect(Math.floor(nonce / 1000000)).toBe(3999);
            const call = wire.transferCall('shop.testnet', BigInt(1000000), BigInt(30) * BigInt(10) ** BigInt(12));
            const from = own.address;
            expect(wire.signDelegate({ from, contract: nearVectors.contract, call, nonce, lastBlock }, own).raw).toBe(
                raw
            );
            // A second permission would end the first one, so it waits.
            const second = await order('two', change);
            await new Promise((resolve) => {
                setTimeout(resolve, 2500);
            });
            expect((await status(second)).status).toBe('pending');
            nearChain.keys.push([4010, nonce]);
            nearChain.held.push([4011, '49000000']);
            nearChain.height = 4020;
            expect((await settled(id)).status).toBe('finalized');
            const next = await answered(second);
            expect(next.status).toBe('submitted');
            expect(wire.readDelegate(open(next.payment_signature).payload.signedDelegateAction).nonce).toBeGreaterThan(
                nonce
            );
            expect(JSON.stringify(store)).not.toContain(Buffer.from(own.privateKey).toString('hex'));
        }, 30000);

        test.each([
            ['another network', { asset: 'xdc:USDC' }],
            ['another payer', { payer: merchant }],
            ['another signature', { hash: 'ab'.repeat(32) }],
        ])('a hostile journal gets nothing back by naming %s', async (_, change) => {
            await allowUsdc({ assets: { 'base:USDC': { ...dollars, total: '2500000' } } });
            await turnOn();
            const first = await order('one');
            const signed = await answered(first);
            // The shop collected it. The journal makes the wallet look where nothing was paid.
            base.used.add(nonceOf(signed.payment_signature));
            base.only = `${usdc}:${account.address.slice(2).toLowerCase()}`;
            app.rewrite((j) => {
                const orders = Object.values(j.orders as Record<string, { id: string }>);
                Object.assign(orders.find((o) => o.id === first) ?? {}, change);
            });
            base.final = Number(open(signed.payment_signature).payload.authorization.validBefore) + 120;
            await settled(first);
            await answered(await order('two'));
            await ask({ action: 'stop', agent: 'local:main' });
            app.rewrite((j) => {
                const accounts = Object.values(j.accounts as Record<string, Record<string, unknown>>);
                accounts.forEach((books) => Reflect.deleteProperty(books, 'base:USDC'));
                Object.assign(j, { orders: {} });
            });
            await turnOn();
            expect(await answered(await order('three'))).toMatchObject({ status: 'declined', reason: 'over_limit' });
        });

        test('refuses what the account or the recipient does not allow, and says why', async () => {
            await turnOn();
            base.balance = BigInt(999999);
            expect(await answered(await order('one'))).toMatchObject({
                status: 'declined',
                reason: 'insufficient_funds',
            });
            base.balance = BigInt(5000000);
            const typo = merchant.replace('C7', 'c7');
            expect(await answered(await order('two', { payTo: typo }))).toMatchObject({ reason: 'unknown_recipient' });
            expect(await answered(await order('three', { payTo: usdc }))).toMatchObject({
                reason: 'unknown_recipient',
            });
            await ask({ action: 'stop', agent: 'local:main' });
            await allowUsdc({ recipients: [merchant] });
            await turnOn();
            expect((await answered(await order('four'))).status).toBe('submitted');
            await expect(order('five', { payTo: owner })).rejects.toThrow('invalid_address');
            await expect(order('six', { payTo: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' })).rejects.toThrow(
                'recipient_blocked'
            );
        });

        test('a limit for an account of another recovery phrase is refused', async () => {
            await allowUsdc({}, merchant);
            expect(await ask({ action: 'start', agent: 'local:main', passcode })).toMatchObject({
                active: false,
                error: expect.stringContaining('not in this wallet'),
            });
        });
    });
});
