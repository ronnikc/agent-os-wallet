import { Buffer } from 'buffer/';
import {
    isKeyAccount,
    keyOfAccount,
    NearAction,
    parseNearAddress,
    signNearTransaction,
    transferCall,
} from '@shared/near/wire';
import { fromBase58 } from '@shared/solana/wire';
import { Account, Balance, NearNetwork, NetworkError, notEnough, PreparedTransfer, rpc, SentTransfer } from './network';

type At = { finality: 'final' } | { block_id: number };
const final: At = { finality: 'final' };
const archive = (network: NearNetwork) => ({ ...network, rpc: network.archive, backup: undefined });
const says = (e: unknown, text: string) => e instanceof NetworkError && e.detail.includes(text);

/** Ask the contract of the token. */
export async function view<T>(network: NearNetwork, method: string, args: object, at: At = final): Promise<T> {
    const reply = await rpc<{ result?: number[]; error?: string }>(network, 'query', {
        request_type: 'call_function',
        account_id: network.contract,
        method_name: method,
        args_base64: Buffer.from(JSON.stringify(args), 'utf8').toString('base64'),
        ...at,
    });
    if (!Array.isArray(reply.result)) throw new NetworkError('Unreadable answer.', String(reply.error ?? ''));
    return JSON.parse(Buffer.from(reply.result).toString('utf8'));
}
const heldBy = async (network: NearNetwork, account: string, at: At = final) =>
    BigInt(await view<string>(network, 'ft_balance_of', { account_id: account }, at));
/** What an account holds of the coin of the network, or undefined if it does not exist. */
const coinOf = (network: NearNetwork, account: string) =>
    rpc<{ amount: string }>(network, 'query', { request_type: 'view_account', account_id: account, ...final }).then(
        ({ amount }) => BigInt(amount),
        (e) => {
            if (says(e, 'UNKNOWN_ACCOUNT')) return undefined;
            throw e;
        }
    );
export async function getBalance(network: NearNetwork, address: string): Promise<Balance> {
    const [usdc, coin] = await Promise.all([heldBy(network, address), coinOf(network, address)]);
    return { usdc, coin: coin ?? 0n, ...(coin === undefined ? { closed: true } : {}) };
}
/** A token reaches only accounts that are registered with its contract. */
export const canReceive = async (network: NearNetwork, address: string) =>
    (await view(network, 'storage_balance_of', { account_id: address })) !== null;

type Key = { nonce: number; permission: unknown; block_height: number; block_hash: string };
/** The key that an account is named after, or undefined as long as the account does not exist or lost it. */
export async function readKey(network: NearNetwork, address: string, at: At = final): Promise<Key | undefined> {
    const reply = await rpc<Key & { error?: string }>(network, 'query', {
        request_type: 'view_access_key',
        account_id: address,
        public_key: keyOfAccount(address),
        ...at,
    }).catch((e) => {
        if (says(e, 'UNKNOWN_ACCOUNT') || says(e, 'UNKNOWN_ACCESS_KEY')) return undefined;
        throw e;
    });
    if (!reply || (reply.error && /does not exist/.test(reply.error))) return undefined;
    if (!Number.isSafeInteger(reply.nonce) || !Number.isSafeInteger(reply.block_height))
        throw new NetworkError('Unreadable answer.');
    return reply.permission === 'FullAccess' ? reply : undefined;
}

const tera = 10n ** 12n;
// What a call does not use comes back.
const gas = { transfer: 15n * tera, anyTransfer: 30n * tera, register: 10n * tera, other: 15n * tera };
// The network reserves at least this price for each unit.
const lowestPrice = 10n ** 9n;
/** The price of a unit of gas, and what it costs to register an account for the token. */
async function readPrices(network: NearNetwork) {
    const [{ gas_price: now }, bounds] = await Promise.all([
        rpc<{ gas_price: string }>(network, 'gas_price', [null]),
        view<{ min: string }>(network, 'storage_balance_bounds', {}),
    ]);
    return { price: BigInt(now) > lowestPrice ? BigInt(now) : lowestPrice, storage: BigInt(bounds.min) };
}
/** Everything that has to hold before the owner can confirm a transfer. */
export async function prepareTransfer(
    network: NearNetwork,
    from: string,
    recipient: string,
    amount: bigint
): Promise<PreparedTransfer> {
    const to = parseNearAddress(recipient);
    if (to === from) throw new NetworkError('This is the account that you are sending from.');
    if (to === network.contract) throw new NetworkError('Money sent to this address is lost.');
    if (amount <= 0n) throw new NetworkError('Enter an amount.');
    const { chain_id: chain } = await rpc<{ chain_id: string }>(network, 'status', []);
    if (network.id !== `near:${chain}`) throw new NetworkError('The server belongs to another network.');
    const { usdc, coin } = await getBalance(network, from);
    if (usdc < amount) throw notEnough(network);
    const closed = (await coinOf(network, to)) === undefined;
    // Only an account that is named after a key opens by itself.
    if (closed && !isKeyAccount(to)) throw new NetworkError('There is no account with this name.');
    const registers = !(await canReceive(network, to));
    if (coin === 0n || !(await readKey(network, from)))
        throw new NetworkError(`Sending needs a little ${network.coin} on ${network.name} for the network fee.`);
    const { price, storage: least } = await readPrices(network);
    const storage = registers ? least : 0n;
    const forTransfer = network.token ? gas.anyTransfer : gas.transfer;
    const units = forTransfer + gas.other + (registers ? gas.register : 0n) + (closed ? gas.other : 0n);
    const fee = units * price + storage + 2n;
    if (coin < fee)
        throw new NetworkError(`There is not enough ${network.coin} on ${network.name} for the network fee.`);
    const sign = async (account: Account) => {
        const key = await readKey(network, from);
        if (!key) throw new NetworkError('The account cannot send at the moment. Try again.');
        const transaction = (receiver: string, nonce: number, actions: NearAction[]) =>
            signNearTransaction({ from, to: receiver, nonce, blockHash: key.block_hash, actions }, account);
        const nonce = key.nonce + (closed ? 2 : 1);
        const register = {
            method: 'storage_deposit',
            args: { account_id: to, registration_only: true },
            gas: gas.register,
            deposit: storage,
        };
        return {
            ...transaction(network.contract, nonce, [
                ...(registers ? [register] : []),
                transferCall(to, amount, forTransfer),
            ]),
            nonce,
            // The smallest amount is enough to open the account, so that it can pay with USDC from then on.
            ...(closed ? { first: transaction(to, nonce - 1, [{ transfer: 1n }]).raw } : {}),
        };
    };
    return { to, amount, fee, opens: registers, first: closed, sign };
}

type Part = { to: string; amount: bigint };
/** Two payments in one transaction: to an address that is new, and the fee of this wallet. Both arrive, or none. */
export async function prepareDeposit(network: NearNetwork, from: string) {
    const { chain_id: chain } = await rpc<{ chain_id: string }>(network, 'status', []);
    if (network.id !== `near:${chain}`) throw new NetworkError('The server belongs to another network.');
    if (!(await readKey(network, from)))
        throw new NetworkError(`Moving needs a little ${network.coin} on ${network.name} for the network fee.`);
    const { price, storage } = await readPrices(network);
    const forTransfer = network.token ? gas.anyTransfer : gas.transfer;
    const sign = async (account: Account, deposit: Part, fee: Part) => {
        const key = await readKey(network, from);
        if (!key) throw new NetworkError('The account cannot send at the moment. Try again.');
        const nonce = key.nonce + 1;
        const register = {
            method: 'storage_deposit',
            args: { account_id: deposit.to, registration_only: true },
            gas: gas.register,
            deposit: storage,
        };
        const actions = [
            register,
            ...[deposit, fee].filter((p) => p.amount > 0n).map((p) => transferCall(p.to, p.amount, forTransfer)),
        ];
        const to = network.contract;
        return { ...signNearTransaction({ from, to, nonce, blockHash: key.block_hash, actions }, account), nonce };
    };
    return { cost: (gas.register + 2n * forTransfer + gas.other) * price + storage + 2n, sign };
}

const send = (network: NearNetwork, raw: string, until: 'NONE' | 'INCLUDED') =>
    rpc<unknown>(network, 'send_tx', { signed_tx_base64: raw, wait_until: until });
export async function broadcast(network: NearNetwork, { first, raw }: Pick<SentTransfer, 'first' | 'raw'>) {
    // The numbers of both only count up, so the first one has to arrive first.
    if (first) await send(network, first, 'INCLUDED').catch(() => undefined);
    await send(network, raw, 'NONE');
}
type Result = { final_execution_status: string; status?: Record<string, unknown> };
/** Ask for a transaction, also where old blocks are kept. Undefined if it is unknown in both places. */
async function find(network: NearNetwork, { hash, from }: Pick<SentTransfer, 'hash' | 'from'>) {
    const params = { tx_hash: hash, sender_account_id: from, wait_until: 'NONE' };
    const look = (at: NearNetwork) =>
        rpc<Result>(at, 'tx', params).catch((e) => {
            if (says(e, 'UNKNOWN_TRANSACTION')) return undefined;
            throw e;
        });
    return (await look(network)) ?? look(archive(network));
}
/** Whether a transaction went through. The server finds it by its name, whoever sent it. */
export async function wentThrough(network: NearNetwork, hash: string, from: string) {
    const found = await find(network, { hash, from });
    return found?.final_execution_status === 'FINAL' && !('Failure' in (found.status ?? {}));
}
export async function follow(network: NearNetwork, t: SentTransfer): Promise<SentTransfer['status']> {
    const result = ({ final_execution_status: done, status = {} }: Result) => {
        if (done !== 'FINAL') return 'sent';
        return 'Failure' in status ? 'failed' : 'done';
    };
    const found = await find(network, t);
    if (found) return result(found);
    const key = await readKey(network, t.from);
    if (key && key.nonce >= t.nonce) {
        // The number of this transfer was used. Look again, because it may have arrived between the two questions.
        const late = await find(network, t);
        return late ? result(late) : 'replaced';
    }
    try {
        await broadcast(network, t);
    } catch (e) {
        // The network takes a transaction for about a day. After that it can never arrive.
        if (says(e, 'Expired')) return 'replaced';
    }
    return 'sent';
}

// The network allows some time for the transfer that follows a used permission. Long after that, it failed.
const BLOCKS_FOR_TRANSFER = 300;
const MARGIN = 5;
const LONGEST = 1000;
const MOST_MISSING = 10;
/** The blocks that used a permission, and what the account held before. What is final never changes. */
const known = new Map<string, { height: number; block: string; before?: bigint }>();
export type Payment = { ok: boolean; block: string } | 'absent' | undefined;
/**
 * Whether a permission that the agent handed out was used. The service that uses it sends its own transaction, which the
 * wallet does not know. But every permission has a number, and the key of the account remembers the last one.
 */
export async function readPayment(
    network: NearNetwork,
    payer: string,
    nonce: number,
    lastBlock: number
): Promise<Payment> {
    const last = await readKey(network, payer);
    if (!last) return undefined;
    // No block after the last one can use the permission.
    if (last.nonce < nonce) return last.block_height > lastBlock + MARGIN ? 'absent' : undefined;
    const old = archive(network);
    /** The key at a height, or in the closest block before it. Some heights have no block. */
    const at = async (height: number, lowest: number, tries = MOST_MISSING): Promise<Key | undefined> => {
        if (height <= lowest) return undefined;
        try {
            return await readKey(old, payer, { block_id: height });
        } catch (e) {
            if (!says(e, 'UNKNOWN_BLOCK') || !tries) throw e;
            return at(height - 1, lowest, tries - 1);
        }
    };
    /** The first block that shows a number as high as this one. */
    const search = async (low: number, high: Key): Promise<Key> => {
        if (high.block_height - low <= 1) return high;
        const middle = Math.floor((low + high.block_height) / 2);
        const found = await at(middle, low);
        // There is no block between `low` and `middle`, or none in which the account existed.
        if (!found) return search(middle, high);
        return found.nonce >= nonce ? search(low, found) : search(Math.max(middle, found.block_height), high);
    };
    const end = lastBlock + MARGIN;
    const name = `${payer}:${nonce}`;
    if (!known.has(name)) {
        const high = last.block_height > end ? await at(end, lastBlock - LONGEST) : last;
        if (!high) return undefined;
        // It expired unused, and only a later payment has a higher number.
        if (high.nonce < nonce) return 'absent';
        // A higher number in that block belongs to a later permission. The wallet signs one at a time, so this is not
        // expected. Both can be in the block, so this one counts as used, and the limits never allow too much.
        const used = await search(Math.min(lastBlock, high.block_height) - LONGEST, high);
        const earlier = await at(used.block_height - 1, used.block_height - 20);
        known.set(name, {
            height: used.block_height,
            block: Buffer.from(fromBase58(used.block_hash)).toString('hex'),
            before: earlier && (await heldBy(old, payer, { block_id: earlier.block_height })),
        });
    }
    const { height, block, before } = known.get(name) as { height: number; block: string; before?: bigint };
    const after = await heldBy(network, payer);
    if (before === undefined || after < before) return { ok: true, block };
    return last.block_height > height + BLOCKS_FOR_TRANSFER ? { ok: after !== before, block } : undefined;
}
