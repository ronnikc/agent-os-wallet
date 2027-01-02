import { tokenAccountOf } from '@shared/solana/wire';
import { EvmNetwork, NearNetwork, NetworkError, rpc, SolanaNetwork, UsdcNetwork } from './network';

/** USDC, or the token in its place, that arrived or left. `id` also tells two payments in one transaction apart. */
export type Movement = {
    id: string;
    hash: string;
    /** Whether it left the account. */
    out: boolean;
    /** The other account, if it is known. */
    other: string;
    amount: string;
    time: number;
    /** The block can still be replaced, so this entry is searched again. */
    open?: boolean;
};
type Known = {
    list: Movement[];
    /** The first block that was not searched for good. */
    next?: number;
    /** Transactions on Solana that were read before. */
    seen?: string[];
};
const storage = 'usdcHistoryV1';
const most = 50;

const transferEvent = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
// The newest blocks can still be replaced, so they are searched again the next time.
const unsettled = 50;
type Log = { topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string };
async function onEvm(network: EvmNetwork, owner: string, known: Known): Promise<Known> {
    const { url, range, pages } = network.logs;
    const server = { name: network.name, rpc: url };
    const head = Number(await rpc<string>(server, 'eth_blockNumber', []));
    if (!Number.isSafeInteger(head)) throw new NetworkError('Unreadable answer.');
    const start = Math.max(known.next ?? 0, head - range * pages + 1, 0);
    const own = `0x${owner.slice(2).toLowerCase().padStart(64, '0')}`;
    const found: Log[] = [];
    for (let from = start; from <= head; from += range) {
        const to = Math.min(from + range - 1, head);
        // One after the other, because free servers limit their visitors.
        // eslint-disable-next-line no-await-in-loop
        const parts = await Promise.all(
            [
                [transferEvent, null, own],
                [transferEvent, own],
            ].map((topics) =>
                rpc<Log[]>(server, 'eth_getLogs', [
                    {
                        address: network.usdc.contract,
                        fromBlock: `0x${from.toString(16)}`,
                        toBlock: `0x${to.toString(16)}`,
                        topics,
                    },
                ])
            )
        );
        found.push(...parts.flat());
    }
    // Anyone can send nothing from any address, to place a false address in this list.
    const real = found
        .filter((l) => /^0x[0-9a-f]{64}$/i.test(l.data) && BigInt(l.data) > 0n && l.topics[1] !== l.topics[2])
        .sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber))
        .slice(-most);
    const times = new Map<string, number>();
    // eslint-disable-next-line no-restricted-syntax
    for (const { blockNumber } of real)
        if (!times.has(blockNumber)) {
            // eslint-disable-next-line no-await-in-loop
            const block = await rpc<{ timestamp: string } | null>(server, 'eth_getBlockByNumber', [blockNumber, false]);
            if (!block) throw new NetworkError('Unreadable answer.');
            times.set(blockNumber, Number(block.timestamp) * 1000);
        }
    const next = Math.max(head - unsettled, start);
    const entry = (l: Log) => ({
        id: `${l.transactionHash}:${Number(l.logIndex)}`,
        hash: l.transactionHash,
        out: l.topics[1].toLowerCase() === own,
        other: `0x${l.topics[l.topics[1].toLowerCase() === own ? 2 : 1].slice(-40)}`,
        amount: BigInt(l.data).toString(),
        time: times.get(l.blockNumber) as number,
        block: Number(l.blockNumber),
    });
    const fresh = real.map(entry);
    const old = known.list.filter((r) => !fresh.some(({ id }) => id === r.id) && !r.open);
    return {
        next,
        list: [...fresh.map(({ block, ...r }) => (block >= next ? { ...r, open: true } : r)), ...old],
    };
}

const searched = 20;
type Held = { mint: string; owner?: string; uiTokenAmount: { amount: string } };
type Read = { blockTime: number | null; meta: { err: unknown; preTokenBalances: Held[]; postTokenBalances: Held[] } };
async function onSolana(network: SolanaNetwork, owner: string, known: Known): Promise<Known> {
    const options = { commitment: 'finalized' };
    const all = await rpc<{ signature: string; err: unknown }[]>(network, 'getSignaturesForAddress', [
        tokenAccountOf(owner, network.mint, network.token?.program),
        { ...options, limit: searched },
    ]);
    const list = [...known.list];
    const seen = known.seen ?? [];
    // eslint-disable-next-line no-restricted-syntax
    for (const { signature } of all.filter((e) => !e.err && !seen.includes(e.signature))) {
        // eslint-disable-next-line no-await-in-loop
        const found = await rpc<Read | null>(network, 'getTransaction', [
            signature,
            { ...options, encoding: 'base64', maxSupportedTransactionVersion: 0 },
        ]);
        if (!found) throw new NetworkError('Unreadable answer.');
        const change = new Map<string, bigint>();
        const count = (held: Held[], sign: bigint) =>
            held
                .filter((h) => h.mint === network.mint && h.owner)
                .forEach((h) =>
                    change.set(
                        h.owner as string,
                        (change.get(h.owner as string) ?? 0n) + sign * BigInt(h.uiTokenAmount.amount)
                    )
                );
        count(found.meta.preTokenBalances, -1n);
        count(found.meta.postTokenBalances, 1n);
        const amount = change.get(owner) ?? 0n;
        const out = amount < 0n;
        if (amount)
            list.push({
                id: signature,
                hash: signature,
                out,
                other: [...change].find(([who, c]) => who !== owner && c && c < 0n !== out)?.[0] ?? '',
                amount: (out ? -amount : amount).toString(),
                time: (found.blockTime ?? 0) * 1000,
            });
        seen.push(signature);
    }
    return { list, seen: seen.slice(-200) };
}

type Transfer = {
    block_timestamp: string;
    transaction_id: string | null;
    receipt_id: string;
    log_index: number | null;
    other_account_id: string | null;
    asset_id: string;
    amount: string;
};
async function onNear(network: NearNetwork, owner: string): Promise<Known> {
    if (!network.transfers) return { list: [] };
    const response = await fetch(network.transfers, {
        method: 'POST',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            account_id: owner,
            asset_id: `nep141:${network.contract}`,
            desc: true,
            limit: most,
        }),
        signal: AbortSignal.timeout(15000),
    });
    const { transfers } = (await response.json()) as { transfers: Transfer[] };
    return {
        list: transfers
            .filter((t) => t.asset_id === `nep141:${network.contract}` && BigInt(t.amount) !== 0n && t.transaction_id)
            .map((t) => ({
                id: `${t.receipt_id}:${t.log_index}`,
                hash: t.transaction_id as string,
                out: t.amount.startsWith('-'),
                other: t.other_account_id ?? '',
                amount: t.amount.replace('-', ''),
                time: Number(BigInt(t.block_timestamp) / 1000000n),
            })),
    };
}

const read = async (): Promise<Record<string, Known>> => (await chrome.storage.local.get(storage))[storage] ?? {};
const key = ({ id, token }: UsdcNetwork, owner: string) => `${id}:${owner}${token ? `:${token.contract}` : ''}`;
export const loadHistory = async (network: UsdcNetwork, owner: string) =>
    (await read())[key(network, owner)]?.list ?? [];
/** Search for payments since the last time. Public servers only search a few days back. */
export const findHistory = (network: UsdcNetwork, owner: string): Promise<Movement[]> =>
    navigator.locks.request(`usdc-history-${key(network, owner)}`, async () => {
        const known = (await read())[key(network, owner)] ?? { list: [] };
        let next: Known;
        if (network.kind === 'near') next = await onNear(network, owner);
        else
            next =
                network.kind === 'solana' ? await onSolana(network, owner, known) : await onEvm(network, owner, known);
        next.list = next.list.sort((a, b) => b.time - a.time).slice(0, most);
        // Other accounts may have been searched in the meantime.
        await navigator.locks.request('usdc-history', async () =>
            chrome.storage.local.set({ [storage]: { ...(await read()), [key(network, owner)]: next } })
        );
        return next.list;
    });
