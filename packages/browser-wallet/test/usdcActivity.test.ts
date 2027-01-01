import { AccountTransactionType } from '@concordium/web-sdk';
import { BrowserWalletTransaction } from '@popup/shared/utils/transaction-history-types';
import { Payment, paymentsOf } from '@popup/popupX/pages/Base/payments';
import { isUsdc, mergeEntries } from '@popup/popupX/pages/TransactionLog/util';
import { base, Move, xdc } from '../src/shared/usdc';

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
