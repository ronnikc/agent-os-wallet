import {
    AccountAddress,
    AccountInfo,
    AccountTransactionInput,
    AccountTransactionType,
    CcdAmount,
    ConcordiumGRPCClient,
    convertEnergyToMicroCcd,
    getEnergyCost,
    isRejectTransaction,
    TransactionHash,
    TransactionStatusEnum,
} from '@concordium/web-sdk';
import { Cbor, CborAccountAddress, TokenAmount, TokenId, TokenOperationType } from '@concordium/web-sdk/plt';
import { isAddress, parseAddress } from '@shared/evm/signing';
import { isNearAddress } from '@shared/near/wire';
import { isSolanaAddress } from '@shared/solana/wire';
import { keepFirstAccounts } from '@shared/usdc';
import { isUsdc, Offer, readUsdcOutcome } from './usdc';
import { relayRequest } from './relay';

export type LiveCaps = { decimals: number; per: string; daily: string; total: string; count: number };
export type LiveRules = {
    assets: Record<string, LiveCaps>;
    recipients: string[] | null;
    expires: number;
    /** The wallet may pay within the limits without a click. Older grants do not have it. */
    automatic?: boolean;
};
/** The registry record that names the owner of the agent and the account it pays from. All of it is public. */
export type LiveAgentId = { token: string; contract: string; owner: string };
export type LiveGrant = {
    name: string;
    payer: string;
    network: string;
    client: string;
    rules: LiveRules;
    agentId?: LiveAgentId;
    /** The account that pays USDC on Base and XDC. */
    base?: string;
    /** The account that pays USDC on Solana. */
    sol?: string;
    /** The account that pays USDC on NEAR. */
    near?: string;
    paused?: boolean;
};
export type LiveOrder = {
    id: string;
    order: string;
    origin: string;
    payTo: string;
    payer: string;
    network: string;
    asset: string;
    decimals: number;
    amount: string;
    fee?: string;
    status: 'pending' | 'approved' | 'submitted' | 'finalized' | 'failed' | 'declined' | 'cancelled' | 'expired';
    created: number;
    expires: number;
    hash?: string;
    expiry?: number;
    block?: string;
    reason?: string;
    /** Only for USDC: the price of the shop, and what the agent got for it until the shop collected it. */
    offer?: Offer;
    payment?: string;
};
export type LiveState = {
    client: string;
    epoch: number;
    grant: LiveGrant | null;
    books: Record<string, { spent: string; today: string; count: number; date: string }>;
    orders: LiveOrder[];
};

/** An agent on this computer that is not connected yet. It chose the name itself. */
export type LiveRequest = { id: string; requested: string; connected: boolean };

const host = 'com.agent_os.wallet';
/** The only agent of earlier versions. */
const single = 'agentWalletConnectionV1';
const connections = 'agentWalletAgentsV1';
/**
 * Every agent has requests, limits, history and a credential of its own, and it pays from its own account.
 * The ID starts with `local:` for an agent on this computer. With `relay:` the agent is somewhere else, and the
 * background of the wallet takes the place of the companion.
 */
export type Connection = { id: string; auth: string; grant?: LiveGrant };
const mostAgents = 8;
const editAgents = <T>(task: (all: Connection[]) => T | Promise<T>): Promise<T> =>
    navigator.locks.request('agentWalletAgents', async () => {
        const { [single]: old } = await chrome.storage.local.get(single);
        let { [connections]: all } = await chrome.storage.local.get(connections);
        if (old) {
            const { relay, ...one } = old;
            all = [{ ...one, id: relay ? 'relay:main' : 'local:main' }];
            if (one.grant) await keepFirstAccounts(one.grant.payer);
            await chrome.storage.local.set({ [connections]: all });
            await chrome.storage.local.remove(single);
        }
        return task(all ?? []);
    }) as Promise<T>;
export async function loadAgents(): Promise<Connection[]> {
    // Only the change from an earlier version needs to wait for its turn.
    if ((await chrome.storage.local.get(single))[single]) return editAgents((all) => all);
    return (await chrome.storage.local.get(connections))[connections] ?? [];
}
const save = (next: Connection[]) => chrome.storage.local.set({ [connections]: next });
/** Whether the agent comes through a relay. */
export const isRemote = (id: string) => id.startsWith('relay:');
/** What the companion and the background call this agent. */
const nameOf = (id: string) => id.slice(id.indexOf(':') + 1);
const payers = 'agentWalletUsdcPayersV1';
export type Payer = { network: string; payer: string; name: string };
export const loadPayers = async (): Promise<Payer[]> => (await chrome.storage.local.get(payers))[payers] ?? [];
/** Remember who had USDC accounts, so that the owner still finds their money after the agent is gone. */
async function rememberPayer({ network, payer, name }: LiveGrant) {
    const rest = (await loadPayers()).filter((p) => p.network !== network || p.payer !== payer);
    await chrome.storage.local.set({ [payers]: [...rest, { network, payer, name }] });
}
/** A place for one more agent from outside. A place that became free keeps its history for the next one. */
export function newRemote(all: Connection[]) {
    const names = ['main', ...Array.from({ length: mostAgents - 1 }, (_, i) => String(i + 2))];
    const free = names.find((name) => !all.some(({ id, grant }) => grant && id === `relay:${name}`));
    if (!free) throw new Error('Revoke the access of an agent that you no longer use first.');
    return `relay:${free}`;
}

/** Chrome storage returns the keys of an object in another order, so compare them sorted. */
const terms = ({ paused, ...grant }: LiveGrant) =>
    JSON.stringify(grant, (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
            : value
    );
/** The companion runs outside the browser. Never act on permissions that differ from what the owner approved here. */
export const isApproved = (reported: LiveGrant, approved?: LiveGrant) =>
    Boolean(approved) && terms(reported) === terms(approved as LiveGrant);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = { result?: any; error?: string };
export type Transport = (message: {
    op: string;
    args: Record<string, unknown>;
    auth?: string;
    agent?: string;
}) => Promise<Reply>;
/** Starts the companion for one message. */
const once: Transport = (message) => chrome.runtime.sendNativeMessage(host, message);
export const viaRelay: Transport = (message) => relayRequest({ action: 'call', message });
export const openPort = () => chrome.runtime.connectNative(host);

/**
 * - `companion`: the companion refused, or did not answer when there is no code.
 * - `unapproved`: the owner has to approve again before anything can be paid.
 * - `refused`: this payment can never succeed as it is, so asking again does not help. The code tells the agent why.
 */
export class AgentError extends Error {
    constructor(public kind: 'companion' | 'unapproved' | 'refused', message: string, public code?: string) {
        super(message);
    }
}
const refusal = (
    message: string,
    code: 'over_limit' | 'network_fee_over_limit' | 'insufficient_funds' | 'unknown_recipient'
) => new AgentError('refused', message, code);
async function native(
    op: string,
    args: Record<string, unknown>,
    transport: Transport = once,
    { id, auth }: Partial<Connection> = {}
) {
    const reply = await transport({ op, args, auth, ...(id ? { agent: nameOf(id) } : {}) }).catch(() => undefined);
    if (!reply?.result) {
        const code = reply?.error;
        // The wallet checks its own input before it asks, so a companion that refuses it is an old one.
        if (['invalid_input', 'invalid_automatic'].includes(code ?? '') && op === 'configure')
            throw new AgentError(
                'companion',
                'The companion on this computer is from an earlier version. Copy the setup instructions again and paste them into your agent.',
                code
            );
        throw new AgentError(
            'companion',
            code?.replace(/_/g, ' ') ?? 'The agent is not reachable on this computer.',
            code
        );
    }
    return reply.result;
}
type Hello = {
    requested: string | null;
    connected: boolean;
    agents?: { agent: string; requested: string | null; connected: boolean }[];
};
/** The agents on this computer that ask to connect. A companion of an earlier version knows only one. */
export async function findRequests(): Promise<LiveRequest[]> {
    const { agents, ...only }: Hello = await native('hello', {});
    const mine = await loadAgents();
    return (agents ?? [{ ...only, agent: 'main' }])
        .map(({ agent, requested, connected }) => ({ id: `local:${agent}`, requested: requested ?? '', connected }))
        .filter(
            ({ id, requested, connected }) => requested && !(connected && mine.some((c) => c.id === id && c.grant))
        );
}

/** Each Concordium account has many addresses. */
export const sameAccount = (a: string, b: string) => {
    if (isAddress(a) || isAddress(b)) return a.toLowerCase() === b.toLowerCase();
    return [a, b].some((value) => isSolanaAddress(value) || isNearAddress(value))
        ? a === b
        : AccountAddress.isAlias(AccountAddress.fromBase58(a), AccountAddress.fromBase58(b));
};

/** The control credential stays in the extension. It is never shown or given to the agent. */
export async function callCompanion(
    id: string,
    op: string,
    args: Record<string, unknown> = {},
    transport: Transport = isRemote(id) ? viaRelay : once
): Promise<LiveState> {
    const all = await loadAgents();
    const saved = all.find((c) => c.id === id);
    if (!saved && op !== 'pair') throw new AgentError('unapproved', 'Connect your agent first.');
    const ask = async () => {
        const { auth, ...snapshot } = await native(op, args, transport, saved ?? { id });
        return { auth, snapshot };
    };
    if (op === 'pair') {
        if (!saved?.grant && all.filter((c) => c.grant).length >= mostAgents)
            throw new Error('Revoke the access of an agent that you no longer use first.');
        const { auth, snapshot } = await ask();
        await editAgents((list) => save([...list.filter((c) => c.id !== id), { id, auth }]));
        return snapshot;
    }
    if (op === 'configure') {
        const { paused, ...grant } = args.profile as LiveGrant;
        // The limits of an agent hold only if nobody else pays from its account. One at a time, so two windows agree.
        return editAgents(async (list) => {
            const other = list.find(
                (c) => c.id !== id && c.grant?.network === grant.network && sameAccount(c.grant.payer, grant.payer)
            );
            if (other)
                throw new Error(
                    `${other.grant?.name} already pays from this account. Each agent needs its own account.`
                );
            const { snapshot } = await ask();
            if (grant.base || grant.sol || grant.near) await rememberPayer(grant);
            await save(list.map((c) => (c.id === id ? { ...c, grant } : c)));
            return snapshot;
        });
    }
    const { snapshot } = await ask();
    if (op === 'revoke') await editAgents((list) => save(list.filter((c) => c.id !== id)));
    else if (snapshot.grant && !isApproved(snapshot.grant, saved?.grant))
        throw new AgentError(
            'unapproved',
            'The permissions were changed outside this wallet. Approve the connection again.'
        );
    return snapshot as LiveState;
}

/** Remove an agent that does not answer any more. Without this wallet it cannot pay anything. */
export const forgetAgent = (id: string) => editAgents((all) => save(all.filter((c) => c.id !== id)));

/** Ask whether anything needs attention. Cheap enough to repeat every second. */
export async function watchCompanion(
    id: string,
    transport: Transport
): Promise<{ epoch: number; paused: boolean; open: boolean }> {
    return native('watch', {}, transport, { id, auth: (await loadAgents()).find((c) => c.id === id)?.auth });
}

/** One payment at a time across the wallet window and the background, so neither can sign what the other handles. */
export const exclusive = <T>(task: () => Promise<T>): Promise<T> =>
    navigator.locks.request('agentWalletPayment', task) as Promise<T>;

export function parseRecipients(text: string) {
    const list = text
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((value) => {
            try {
                if (isSolanaAddress(value) || isNearAddress(value)) return value;
                return value.startsWith('0x') ? parseAddress(value) : AccountAddress.fromBase58(value).address;
            } catch {
                throw new Error(`This is not a valid address: ${value}`);
            }
        });
    if (!list.length) throw new Error('Add at least one recipient or allow any recipient.');
    return list;
}

/** Build the transfer only from the order on screen. The agent cannot supply a payload, a memo or a contract call. */
export function paymentTransaction(order: Pick<LiveOrder, 'asset' | 'decimals' | 'amount' | 'payTo'>): {
    type: AccountTransactionType;
    payload: AccountTransactionInput;
} {
    const recipient = AccountAddress.fromBase58(order.payTo);
    if (order.asset === 'CCD')
        return {
            type: AccountTransactionType.Transfer,
            payload: { amount: CcdAmount.fromMicroCcd(BigInt(order.amount)), toAddress: recipient },
        };
    return {
        type: AccountTransactionType.TokenUpdate,
        payload: {
            tokenId: TokenId.fromString(order.asset),
            operations: Cbor.encode([
                {
                    [TokenOperationType.Transfer]: {
                        amount: TokenAmount.create(BigInt(order.amount), order.decimals),
                        recipient: CborAccountAddress.fromAccountAddress(recipient),
                    },
                },
            ]),
        },
    };
}

export const tokenBalance = (info: AccountInfo, asset: string) =>
    info.accountTokens.find(({ id }) => id.toString() === asset)?.state.balance;

/** What CCD is worth at the rate that the chain itself uses for its fees. Validators update it, so it is not a market price. */
export function inEuro(microCcd: bigint, perEuro: { numerator: bigint; denominator: bigint }) {
    const cents = Number((microCcd * BigInt(10000) * perEuro.denominator) / perEuro.numerator) / 100;
    return cents < 0.5 ? 'less than €0.01' : `about €${(Math.round(cents) / 100).toFixed(2)}`;
}

export async function networkFee(client: ConcordiumGRPCClient, order: LiveOrder) {
    const { type, payload } = paymentTransaction(order);
    return convertEnergyToMicroCcd(getEnergyCost(type, payload), await client.getBlockChainParameters());
}

/** The agent sees the fee in its budget. So it does not ask for a payment that only the fee takes above a limit. */
export async function reportFees(
    id: string,
    client: ConcordiumGRPCClient,
    { payer, rules }: LiveGrant,
    transport?: Transport
) {
    // The service that is paid covers the network fee of a USDC payment.
    const assets = Object.entries(rules.assets).filter(([asset]) => !isUsdc({ asset }));
    if (!assets.length) return;
    const parameters = await client.getBlockChainParameters();
    const values = assets.map(([asset, { decimals, per }]) => {
        // The largest amount, because a longer number costs a little more.
        const amount = per === '0' ? '1' : per;
        const { type, payload } = paymentTransaction({ asset, decimals, amount, payTo: payer });
        const fee = convertEnergyToMicroCcd(getEnergyCost(type, payload), parameters);
        return [asset, fee.microCcdAmount.toString()];
    });
    await callCompanion(id, 'fees', { values: Object.fromEntries(values) }, transport);
}

/** Checks that the wallet makes itself, right before it signs. Do not rely on the companion for these. */
export async function preflight(
    client: ConcordiumGRPCClient,
    genesisHash: string,
    payer: string,
    order: LiveOrder,
    fee: CcdAmount.Type,
    { rules }: LiveGrant
) {
    if (order.network !== genesisHash) throw new Error('This payment belongs to another network.');
    if (order.payer !== payer) throw new Error('This payment belongs to another account.');
    if (order.status !== 'pending' || order.expires <= Date.now()) throw new Error('This request has expired.');
    if (order.asset === 'CCD' && order.decimals !== 6) throw new Error('Unexpected token precision.');
    const caps = Object.entries(rules.assets).find(([asset]) => asset === order.asset)?.[1];
    if (!caps || caps.decimals !== order.decimals || BigInt(order.amount) > BigInt(caps.per))
        throw refusal('This payment is above the limit you approved.', 'over_limit');
    if (rules.expires && rules.expires <= Date.now()) throw new Error('The access you approved has ended.');
    const sender = AccountAddress.fromBase58(payer);
    const recipient = AccountAddress.fromBase58(order.payTo);
    if (AccountAddress.isAlias(sender, recipient)) throw new Error('The payer and the recipient are the same account.');
    if (rules.recipients && !rules.recipients.some((r) => sameAccount(r, recipient.address)))
        throw refusal('You have not allowed this recipient.', 'unknown_recipient');
    const { genesisBlock } = await client.getConsensusStatus();
    if (genesisBlock.toString() !== genesisHash) throw new Error('The node is on another network.');
    try {
        await client.getAccountInfo(recipient);
    } catch (e) {
        if ((e as { code?: string }).code !== 'NOT_FOUND')
            throw new Error('The recipient account could not be checked. Try again in a moment.');
        throw refusal('The recipient account could not be found on this network.', 'unknown_recipient');
    }
    const account = await client.getAccountInfo(sender);
    const ccd = fee.microCcdAmount + (order.asset === 'CCD' ? BigInt(order.amount) : BigInt(0));
    if (account.accountAvailableBalance.microCcdAmount < ccd)
        throw refusal('Insufficient CCD for the payment and the network fee.', 'insufficient_funds');
    if (order.asset === 'CCD') return;
    const balance = tokenBalance(account, order.asset);
    if (!balance || balance.decimals !== order.decimals)
        throw refusal('The payer does not hold this token.', 'insufficient_funds');
    if (balance.value < BigInt(order.amount)) throw refusal('Insufficient token balance.', 'insufficient_funds');
}

const ledger = 'agentWalletAutomaticV1';
type Spent = {
    id: string;
    order: string;
    asset: string;
    /** The account that signed. Missing in records of version 0.2. */
    payer?: string;
    amount: string;
    fee: string;
    day: string;
    /** Set right before the transaction is broadcast. */
    hash?: string;
    expiry?: number;
};
type Ledger = Record<string, Spent[]>;
const editLedger = <T>(edit: (books: Ledger) => T): Promise<T> =>
    navigator.locks.request('agentWalletLedger', async () => {
        const books: Ledger = (await chrome.storage.local.get(ledger))[ledger] ?? {};
        const result = edit(books);
        await chrome.storage.local.set({ [ledger]: books });
        return result;
    }) as Promise<T>;
const sum = (list: Spent[], pick: (s: Spent) => string) => list.reduce((n, s) => n + BigInt(pick(s)), BigInt(0));

/**
 * Nobody looks at an automatic payment before it is signed. So the wallet keeps its own record of what it paid that way
 * and enforces the limits itself, even if another program rewrites the journal of the companion.
 */
export const reserve = (order: LiveOrder, fee: CcdAmount.Type, { rules, network, payer }: LiveGrant) =>
    editLedger((books) => {
        const key = `${network}:${payer}`;
        const paid = books[key] ?? [];
        if (paid.some((s) => s.id === order.id || s.order === order.order))
            throw refusal('This order was already paid automatically.', 'over_limit');
        const entry: Spent = {
            id: order.id,
            order: order.order,
            asset: order.asset,
            payer: order.payer,
            amount: order.amount,
            fee: fee.microCcdAmount.toString(),
            day: new Date().toISOString().slice(0, 10),
        };
        const all = [...paid, entry];
        const today = all.filter((s) => s.day === entry.day);
        (isUsdc(order) ? [order.asset] : [order.asset, 'CCD']).forEach((asset) => {
            const caps = rules.assets[asset];
            const used = (list: Spent[]) =>
                sum(list, (s) => (s.asset === asset ? s.amount : '0')) +
                (asset === 'CCD' ? sum(list, (s) => s.fee) : BigInt(0));
            const fits = (extra: bigint) =>
                used(today) - extra <= BigInt(caps.daily) && used(all) - extra <= BigInt(caps.total);
            if (caps && fits(BigInt(0))) return;
            if (caps && asset === 'CCD' && fits(fee.microCcdAmount))
                throw refusal(
                    'The network fee takes this payment above the limit you approved.',
                    'network_fee_over_limit'
                );
            throw refusal('This payment and its network fee are above the limit you approved.', 'over_limit');
        });
        if (today.filter((s) => s.asset === order.asset).length > rules.assets[order.asset].count)
            throw refusal('The number of payments for today is used up.', 'over_limit');
        Object.assign(books, { [key]: all });
    });
/** Remember what is about to be broadcast, so nothing but this transaction can settle the entry. */
export const markSent = (id: string, hash: string, expiry: number) =>
    editLedger((books) => {
        const entry = Object.values(books)
            .flat()
            .find((s) => s.id === id);
        if (!entry || entry.hash) throw new Error('This payment has no reservation.');
        Object.assign(entry, { hash, expiry });
    });
/** The companion did not accept the reservation and nothing was signed. The request can be tried again. */
export const forget = (id: string) =>
    editLedger((books) =>
        Object.entries(books).forEach(([key, list]) =>
            Object.assign(books, { [key]: list.filter((s) => s.id !== id || s.hash) })
        )
    );
/**
 * No amount moved. The entry stays, so the same order is never signed again. Everything that decided where the wallet
 * looked for the payment comes from the companion, so it must be what this wallet recorded itself.
 */
const giveBack = ({ id, hash, expiry, asset, network, payer }: LiveOrder, keepFee: boolean) =>
    editLedger((books) =>
        Object.entries(books)
            .filter(([key]) => key.startsWith(`${network}:`))
            .flatMap(([, list]) => list)
            .filter((s) => s.id === id && s.hash === hash && s.expiry === expiry)
            .filter((s) => s.asset === asset && (s.payer ?? payer) === payer)
            .forEach((s) => Object.assign(s, { amount: '0' }, keepFee ? {} : { fee: '0' }))
    );

/** Messages between the wallet window and the background, which holds the key while it pays automatically. */
export type AutomaticRequest =
    | { action: 'verify'; passcode: string }
    | { action: 'start'; agent: string; passcode: string }
    | { action: 'status' | 'stop'; agent: string };
export type AutomaticState = { active: boolean; ended?: string; error?: string };

export type Outcome = { outcome: 'finalized' | 'rejected'; block: string } | { outcome: 'not_included'; block: null };
// Public endpoints balance requests over several nodes. Wait well past the expiry so that a
// node that lags behind cannot make a finalized payment look absent.
const absenceMargin = 300000;

async function lookup(client: ConcordiumGRPCClient, hash: string): Promise<Outcome | 'waiting' | 'absent'> {
    try {
        const status = await client.getBlockItemStatus(TransactionHash.fromHexString(hash));
        if (status.status !== TransactionStatusEnum.Finalized) return 'waiting';
        const { blockHash, summary } = status.outcome;
        // A newer protocol may add a kind this SDK cannot read. Never report that as paid.
        if (!summary) return 'waiting';
        return { outcome: isRejectTransaction(summary) ? 'rejected' : 'finalized', block: blockHash.toString() };
    } catch (e) {
        if ((e as { code?: string }).code === 'NOT_FOUND') return 'absent';
        throw e;
    }
}

/** Read the final result of a submitted payment, or undefined while it is still open. */
export async function readOutcome(
    client: ConcordiumGRPCClient,
    order: Pick<LiveOrder, 'hash' | 'expiry' | 'network'>
): Promise<Outcome | undefined> {
    if (!order.hash || !order.expiry) return undefined;
    const { genesisBlock, lastFinalizedBlock } = await client.getConsensusStatus();
    if (genesisBlock.toString() !== order.network) return undefined;
    const first = await lookup(client, order.hash);
    if (first === 'waiting') return undefined;
    if (first !== 'absent') return first;
    // An expired transaction can never be included. Only finalized chain time proves the expiry.
    const { blockSlotTime } = await client.getBlockInfo(lastFinalizedBlock);
    if (blockSlotTime.getTime() <= order.expiry + absenceMargin) return undefined;
    const second = await lookup(client, order.hash);
    if (second === 'waiting') return undefined;
    return second === 'absent' ? { outcome: 'not_included', block: null } : second;
}

/** Report the final result of a sent payment, if the chain has one. */
export async function settle(agent: string, client: ConcordiumGRPCClient, order: LiveOrder, transport?: Transport) {
    const result = await (isUsdc(order) ? readUsdcOutcome(order) : readOutcome(client, order));
    if (!result) return undefined;
    const next = await callCompanion(agent, 'settle', { id: order.id, ...result }, transport);
    if (result.outcome !== 'finalized') await giveBack(order, result.outcome === 'rejected');
    return next;
}
/** Give up a payment that was approved but never signed. */
export async function release(agent: string, order: LiveOrder, transport?: Transport) {
    const next = await callCompanion(agent, 'release', { id: order.id }, transport);
    await giveBack({ ...order, hash: undefined, expiry: undefined }, false);
    return next;
}

const site = 'https://agent-os-protocol.com/agent-os-wallet';
/** Everything an agent needs to install the companion. The checksum pins the exact file built with this wallet. */
export const agentInstructions = (
    extension: string,
    sha256: string
) => `Set up my Agent OS Wallet on this computer. Do the steps yourself. Stop only when I have to act.

1. You need to run commands on this computer itself, not in the cloud. If you cannot, tell me and stop. If your app runs commands in a sandbox, run these outside it, and ask me when that needs my approval.
2. Check for Node.js 22.16 or newer with "node --version". If it is missing, install the current LTS version from nodejs.org.
3. Download the companion, a small program that runs only on this computer. The source is open.
   ${site}/agent-companion-${sha256.slice(0, 12)}.cjs
   If that fails, use agent-companion.cjs from the "extension" folder of the wallet I downloaded.
4. Check that its SHA-256 is ${sha256}
   Never run a file with another checksum.
5. Run: node <downloaded file> setup --agent NAME --extension ${extension}
   Use your own name: claude-desktop, claude-code, chatgpt, codex, antigravity, cursor or other. My wallet keeps the limits and the history of each agent apart by that name. This installs the companion in .agent-os-wallet in my home folder, connects it to my browser and adds it to your MCP settings. If it prints MCP settings, add them yourself.
6. Tell me to open the Agent OS Wallet in my browser, select the robot icon and follow the steps there until I select "Approve connection". Then run the "wait" command that setup printed. Repeat it until it says "Connected".
7. Tell me in plain words what you may spend. If I must restart you before you see the MCP tools, say so. Until then use the "call" command that setup printed.
   After the restart, call the MCP tool get_budget instead of "wait". Do not run setup again.

Rules from now on: payments are real. Propose one only for something I asked you to pay for. I approve it in my wallet, unless I turned on automatic payments. I do every step in the wallet myself, so never click or type there. Then check payment_status. Only "finalized" means paid. Never pay twice for the same order. Never ask for my seed phrase, passcode or private keys.`;

export async function liveInstructions() {
    const file = await (await fetch(chrome.runtime.getURL('agent-companion.cjs'))).arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', file));
    return agentInstructions(
        chrome.runtime.id,
        Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
    );
}
