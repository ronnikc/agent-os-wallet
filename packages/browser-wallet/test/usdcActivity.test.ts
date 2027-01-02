import { AccountTransactionType } from '@concordium/web-sdk';
import { BrowserWalletTransaction } from '@popup/shared/utils/transaction-history-types';
import { Payment, paymentsOf } from '@popup/popupX/pages/Base/payments';
import { isUsdc, mergeEntries } from '@popup/popupX/pages/TransactionLog/util';
import { base, Move, swapOf, UsdcNetwork, xdc } from '../src/shared/usdc';

jest.mock('@popup/shell/i18n', () => ({ t: (key: string) => key }));

const ccd = (time: number) =>
    ({
        time: BigInt(time),
        transactionHash: `c${time}`,
        type: AccountTransactionType.Transfer,
    } as BrowserWalletTransaction);
const pay = (time: number) => ({ time: time * 1000 + 999, key: `u${time}`, hash: `u${time}` } as Payment);
const names = (...list: Parameters<typeof mergeEntries>) =>
    mergeEntries(...list).map((e) => (isUsdc(e) ? e.key : e.transactionHash));

test('both lists are one list, newest first', () => {
    expect(names([ccd(30), ccd(10)], [pay(40), pay(20), pay(5)], false)).toEqual(['u40', 'c30', 'u20', 'c10', 'u5']);
    expect(names([], [pay(2), pay(1)], false)).toEqual(['u2', 'u1']);
    expect(names([ccd(1)], [], true)).toEqual(['c1']);
});

test('older payments wait for the older pages of Concordium', () => {
    expect(names([ccd(30), ccd(10)], [pay(20), pay(5)], true)).toEqual(['c30', 'u20', 'c10']);
    expect(names([ccd(30), ccd(10), ccd(3)], [pay(20), pay(5)], true)).toEqual(['c30', 'u20', 'c10', 'u5', 'c3']);
});

test('a move is one line on each network, and a payment that is recorded twice is listed once', () => {
    const own = `0x${'1'.repeat(40)}`;
    const shop = `0x${'2'.repeat(40)}`;
    const move = {
        source: base.id,
        target: xdc.id,
        from: own,
        to: own,
        hash: '0xburn',
        arrival: '0xmint',
        later: { hash: '0xfee' },
        amount: '2000000',
        least: '1938154',
        time: 5,
        status: 'arrived',
    } as Move;
    const found = (hash: string, other: string, out: boolean, time: number) => [
        { id: `${hash}:1`, hash, out, other, amount: '10000', time },
    ];
    const t = ((key: string, o?: Record<string, string>) => [key, ...Object.values(o ?? {})].join(' ')) as never;
    const sent = { hash: '0xpay', to: shop, amount: '10000', time: 8, status: 'done' } as never;
    const lines = (list: Payment[]) => list.map((p) => `${p.title} | ${p.other} | ${p.amount} | ${p.hash}`);
    const onBase = paymentsOf(
        t,
        base,
        own,
        {
            moves: [move],
            transfers: [sent],
            found: [
                ...found('0xburn', shop, true, 5),
                ...found('0xfee', shop, true, 6),
                ...found('0xpay', shop, true, 9),
            ],
        },
        (a) => (a === shop ? 'Shop' : undefined)
    );
    expect(lines(onBase)).toEqual([
        'status.done | toShort Shop | −0.01 USDC | 0xpay',
        'movedTo XDC Network | ownAccount | −2.00 USDC | 0xburn',
    ]);
    const onXdc = paymentsOf(
        t,
        xdc,
        own,
        { moves: [move], transfers: [], found: found('0xmint', shop, false, 7) },
        () => undefined
    );
    expect(lines(onXdc)).toEqual(['movedFrom Base | ownAccount | +1.938154 USDC | 0xmint']);
    expect([onBase[1].out, onXdc[0].out, onXdc[0].isMove]).toEqual([true, false, true]);
});

test('a move shows what arrived, and until then the least that was promised', () => {
    const own = `0x${'1'.repeat(40)}`;
    const t = ((key: string, o?: Record<string, string>) => [key, ...Object.values(o ?? {})].join(' ')) as never;
    const ids = { source: xdc.id, target: base.id, from: own, to: own, hash: '0xa', arrival: '0xb', time: 5 };
    const move = { ...ids, amount: '1000000', least: '990000', status: 'arrived' } as Move;
    const line = (network: typeof base, m: Partial<Move>) =>
        paymentsOf(t, network, own, { moves: [{ ...move, ...m }], transfers: [], found: [] }, () => undefined)[0];
    expect(line(base, {}).amount).toBe('+0.99 USDC');
    expect(line(base, { got: '997326' }).amount).toBe('+0.997326 USDC');
    expect(line(xdc, { buys: true, least: '400000000000000' }).other).toBe('buyGets 0.0004 ETH Base');
    expect(line(xdc, { buys: true, least: '1', got: '500000000000000' }).other).toBe('buyGot 0.0005 ETH Base');
});

test('a swap is one line on the page of each token, with its own amount', () => {
    const own = `0x${'1'.repeat(40)}`;
    const bitcoin = swapOf(base) as UsdcNetwork;
    const t = ((key: string, o?: Record<string, string>) => [key, ...Object.values(o ?? {})].join(' ')) as never;
    const swap = {
        source: base.id,
        target: base.id,
        from: own,
        to: own,
        hash: '0xout',
        arrival: '0xin',
        deposit: '0xservice',
        amount: '2000000',
        fee: '10000',
        least: '4000',
        got: '4100',
        gets: bitcoin.token,
        time: 5,
        status: 'arrived',
        later: { hash: '0xfee', status: 'done' },
    } as Move;
    const lines = (network: UsdcNetwork, move: Move) =>
        paymentsOf(t, network, own, { moves: [move], transfers: [], found: [] }, () => undefined).map(
            (p) => `${p.title} | ${p.other} | ${p.amount} | ${p.hash} | ${p.out}`
        );
    expect(lines(base, swap)).toEqual(['swapped | buyGot 0.000041 cbBTC Base | −2.00 USDC | 0xout | true']);
    expect(lines(bitcoin, swap)).toEqual(['swapped | swapPair USDC cbBTC | +0.000041 cbBTC | 0xin | false']);
    const back = { ...swap, sells: bitcoin.token, gets: undefined, amount: '4000', fee: '20', least: '1900000' };
    const sentBack = { ...back, got: undefined, arrival: undefined, later: undefined, status: 'returned' } as Move;
    // Nothing was paid for it, so the fee stayed in the account.
    expect(lines(bitcoin, sentBack)).toEqual([
        'moveReturned | buyGets 1.90 USDC Base | −0.0000398 cbBTC | 0xout | true',
    ]);
    expect(lines(base, { ...back, got: '1950000' } as Move)).toEqual([
        'swapped | swapPair cbBTC USDC | +1.95 USDC | 0xin | false',
    ]);
});
