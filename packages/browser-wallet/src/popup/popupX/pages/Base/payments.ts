import { TFunction } from 'react-i18next';
import { formatTokenAmount, shortTokenAmount } from '@popup/popupX/shared/utils/helpers';
import {
    coinShort,
    leaves,
    Move,
    Movement,
    SentTransfer,
    unitOf,
    USDC_DECIMALS,
    UsdcNetwork,
    usdcNetworkOf,
} from '@shared/usdc';

/** After this a move takes longer than usual. */
const LATE = 30 * 60000;
export const isLate = (m: Move) => m.status === 'delivering' && Date.now() - m.time > LATE;
export const usdc = (amount: bigint | string) => formatTokenAmount(BigInt(amount), USDC_DECIMALS, 2);
/** An amount of USDC, or of the token in its place. */
export function amountOn(network: UsdcNetwork, amount: bigint | string) {
    const { symbol, decimals } = unitOf(network);
    return `${formatTokenAmount(BigInt(amount), decimals, Math.min(2, decimals))} ${symbol}`;
}
/** The same for lists, where a token with many decimals is cut after six. */
const listed = (network: UsdcNetwork, amount: bigint | string) =>
    network.token
        ? `${shortTokenAmount(BigInt(amount), network.token.decimals)} ${network.token.symbol}`
        : amountOn(network, amount);
/** An amount of USDC, or of a token that was swapped. */
const unitAmount = (token: Move['sells'], amount: bigint | string) =>
    `${formatTokenAmount(BigInt(amount), token?.decimals ?? USDC_DECIMALS, 2)} ${token?.symbol ?? 'USDC'}`;
export const soldBy = (m: Move, amount: bigint | string) => unitAmount(m.sells, amount);
export const networkName = (id: string) => usdcNetworkOf(id)?.name ?? id;
const short = (address: string) =>
    address.length > 20 ? `${address.slice(0, 8)}…${address.slice(-6)}` : address || '…';

/** What left the account. On Base the fee for a move through NEAR Intents follows after the arrival, or not at all. */
const leftWith = (m: Move) => {
    const follows = usdcNetworkOf(m.source)?.kind === 'evm' && ['arrived', 'delivering', 'returned'].includes(m.status);
    const unpaid = !m.later || m.later.status === 'failed' || m.later.status === 'replaced';
    return m.deposit && follows && unpaid ? BigInt(m.amount) - BigInt(m.fee) : m.amount;
};

/** One line in a list of payments. */
export type Payment = {
    key: string;
    /** Where the transaction behind `hash` is. */
    network: UsdcNetwork;
    hash: string;
    time: number;
    title: string;
    other: string;
    amount: string;
    out: boolean;
    /** Whether it is a move between networks. It is listed on both. */
    isMove?: boolean;
};
type Records = { moves: Move[]; transfers: SentTransfer[]; found: Movement[] };

/** What one account paid and received on one network, newest first. */
export function paymentsOf(
    t: TFunction<'x', 'base'>,
    network: UsdcNetwork,
    address: string,
    { moves, transfers, found }: Records,
    nameOf: (address: string) => string | undefined
): Payment[] {
    // A move is one line, although it is several transactions.
    const ofMoves = moves.flatMap((m) => [m.hash, m.arrival, m.later?.hash, m.claim?.hash]);
    const moveLine = (m: Move): Payment => {
        const out = leaves(m, network, address);
        const other = { network: networkName(out ? m.target : m.source) };
        const coinOf = usdcNetworkOf(m.target) ?? network;
        const { coin } = coinOf;
        const title = {
            sent: t('moveStarted'),
            delivering: out ? t('movingTo', other) : t('movingFrom', other),
            arrived: out ? t('movedTo', other) : t('movedFrom', other),
            returned: t('moveReturned'),
            failed: t('status.failed'),
            replaced: t('status.replaced'),
        };
        const bought = { sent: t('buyStarted'), delivering: t('buying', { coin }), arrived: t('bought', { coin }) };
        const amount = BigInt(m.got ?? m.least);
        const gets = m.buys ? `${coinShort(coinOf, amount)} ${coin}` : unitAmount(m.gets, amount);
        const pair = { from: m.sells?.symbol ?? 'USDC', to: m.gets?.symbol ?? 'USDC' };
        const swapped = { sent: t('swapStarted'), delivering: t('swapping'), arrived: t('swapped') };
        const isSwap = !!(m.sells || m.gets);
        const titles: Partial<typeof title> = { ...(m.buys ? bought : {}), ...(isSwap ? swapped : {}) };
        const where = () => {
            if (out && (m.buys || isSwap))
                return t(m.got ? 'buyGot' : 'buyGets', { amount: gets, network: coinOf.name });
            return isSwap ? t('swapPair', pair) : t('ownAccount');
        };
        return {
            key: m.hash,
            network: m.arrival && !out ? network : usdcNetworkOf(m.source) ?? network,
            hash: m.arrival && !out ? m.arrival : m.hash,
            time: m.time,
            title: titles[m.status] ?? title[m.status],
            other: isLate(m) ? t(m.deposit ? 'moveLateIntents' : 'moveLate') : where(),
            amount: out ? `−${soldBy(m, leftWith(m))}` : `+${gets}`,
            out,
            isMove: true,
        };
    };
    return [
        ...moves.map(moveLine),
        // What the chain confirms replaces the own record of the same payment.
        ...transfers
            .filter(({ hash }) => !found.some((f) => f.hash === hash))
            .map((sent) => ({
                key: sent.hash,
                network,
                hash: sent.hash,
                time: sent.time,
                title: t(`status.${sent.status}`),
                other: t('toShort', { address: short(sent.to) }),
                amount: `−${listed(network, sent.amount)}`,
                out: true,
            })),
        ...found
            .filter(({ hash }) => !ofMoves.includes(hash))
            .map(({ id, hash, time, out, other, amount }) => ({
                key: id,
                network,
                hash,
                time,
                title: t(out ? 'status.done' : 'received'),
                other: t(out ? 'toShort' : 'from', { address: nameOf(other) ?? short(other) }),
                amount: `${out ? '−' : '+'}${listed(network, amount)}`,
                out,
            })),
    ].sort((a, b) => b.time - a.time);
}
