import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAtomValue } from 'jotai';
import { AccountAddress, AccountInfo, CcdAmount } from '@concordium/web-sdk';
import { useAsyncMemo } from 'wallet-common-helpers';
import { grpcClientAtom, networkConfigurationAtom } from '@popup/store/settings';
import { usePrivateKey } from '@popup/shared/utils/account-helpers';
import { useGetTransactionFee, useTransactionSubmit } from '@popup/shared/utils/transaction-helpers';
import { mainnet } from '@shared/constants/networkConfiguration';
import { allowHost, hostReady } from './host';
import {
    callCompanion,
    LiveCaps,
    findRequest,
    liveInstructions,
    LiveGrant,
    LiveOrder,
    LiveRules,
    LiveState,
    parseRecipients,
    paymentTransaction,
    preflight,
    readOutcome,
} from './live';
import { fromUnits, short, toUnits } from './model';
import { Amount, Robot, Row } from './parts';

const views = {
    start: 'Connect your agent',
    limits: 'Spending limits',
    confirm: 'Permissions',
    home: 'Agent wallet',
    review: 'Approve payment',
    receipt: 'Payment details',
    activity: 'Activity',
    revoke: 'Revoke access',
};
type View = keyof typeof views;
const REFRESH_INTERVAL = 4000;
const LOOKUP_INTERVAL = 2000;
const statusText: Record<LiveOrder['status'], string> = {
    pending: 'Waiting for you',
    approved: 'Not sent',
    submitted: 'Sent, waiting for finality',
    finalized: 'Paid',
    failed: 'Failed, nothing was paid',
    declined: 'Declined',
    cancelled: 'Cancelled',
    expired: 'Expired',
};
const reasonText: Record<string, string> = {
    rejected: 'The chain rejected the transaction. The network fee may have been charged.',
    not_included: 'The transaction expired before it reached a block.',
    not_signed: 'The payment was stopped before it was sent.',
};
const microCcd = (amount: CcdAmount.Type) => `${fromUnits(amount.microCcdAmount.toString(), 6)} CCD`;
const amountText = (o: LiveOrder) => `${fromUnits(o.amount, o.decimals)} ${o.asset}`;
const messageOf = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Unable to complete this step.');

type Draft = { per: string; daily: string; total: string; count: string; decimals: number };
const blank = (decimals: number): Draft => ({ per: '0', daily: '0', total: '0', count: '0', decimals });
// A small budget to start with. The owner still approves every payment.
const starter: Draft = { per: '100', daily: '500', total: '2000', count: '10', decimals: 6 };
const toDraft = (c: LiveCaps): Draft => ({
    per: fromUnits(c.per, c.decimals),
    daily: fromUnits(c.daily, c.decimals),
    total: fromUnits(c.total, c.decimals),
    count: String(c.count),
    decimals: c.decimals,
});
function toCaps(asset: string, d: Draft): LiveCaps {
    const per = toUnits(d.per || '0', d.decimals);
    const daily = toUnits(d.daily || '0', d.decimals);
    const total = toUnits(d.total || '0', d.decimals);
    if (BigInt(per) > BigInt(daily) || BigInt(daily) > BigInt(total) || !/^\d{1,3}$/.test(d.count))
        throw new Error(`Check the ${asset} limits. Per payment ≤ daily ≤ lifetime, and up to 999 payments a day.`);
    return { decimals: d.decimals, per, daily, total, count: Number(d.count) };
}

type ReviewProps = {
    order: LiveOrder;
    payer: string;
    grant: LiveGrant;
    send: (op: string, args?: Record<string, unknown>) => Promise<LiveState>;
    done: (state?: LiveState) => void;
    onBusy: (busy: boolean) => void;
};
/** Mounted per order, so a refresh can never swap the payment under the approve button. */
function Review({ order, payer, grant, send, done, onBusy }: ReviewProps) {
    const client = useAtomValue(grpcClientAtom);
    const network = useAtomValue(networkConfigurationAtom);
    const transaction = useRef(paymentTransaction(order)).current;
    const fee = useGetTransactionFee()(transaction.type, transaction.payload);
    const submit = useTransactionSubmit(AccountAddress.fromBase58(payer), transaction.type);
    const key = usePrivateKey(payer);
    const locked = useRef(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    async function guarded(task: () => Promise<void>) {
        if (locked.current) return;
        locked.current = true;
        setBusy(true);
        onBusy(true);
        setError('');
        try {
            await task();
        } catch (e) {
            setError(messageOf(e));
        } finally {
            locked.current = false;
            setBusy(false);
            onBusy(false);
        }
    }
    const approve = () =>
        guarded(async () => {
            if (!fee || !key) throw new Error('The payer account is not ready. Try again in a moment.');
            await preflight(client, network.genesisHash, payer, order, fee, grant);
            await send('claim', { id: order.id });
            let recorded = false;
            try {
                await submit(transaction.payload, fee, async (hash, expiry) => {
                    await send('signed', { id: order.id, hash, expiry: expiry.getTime() });
                    recorded = true;
                });
            } catch {
                if (!recorded) {
                    // Nothing was broadcast. If the companion did record the hash, the chain decides.
                    const released = await send('release', { id: order.id }).catch(() => undefined);
                    done(released);
                    return;
                }
                // The node may have accepted it even though the response was lost. Never send again.
            }
            done(await send('status'));
        });
    return (
        <>
            <section className="aw-hero">
                <small>{network.genesisHash === mainnet.genesisHash ? 'REAL FUNDS · MAINNET' : 'TESTNET'}</small>
                <h3>{amountText(order)}</h3>
                <small>To</small>
                <code>{order.payTo}</code>
            </section>
            <section>
                <Row title="From">{short(payer)}</Row>
                <Row title="Network fee">{fee ? microCcd(fee) : 'Calculating…'}</Row>
                <Row title="Order">{short(order.order)}</Row>
                <Row title="Expires">{new Date(order.expires).toLocaleTimeString()}</Row>
                <small>Merchant named by the agent. The wallet cannot verify it.</small>
                <code>{order.origin}</code>
            </section>
            <p>Payments cannot be reversed. Check the recipient address with the merchant.</p>
            {error && <p role="alert">{error}</p>}
            <button type="button" className="aw-primary" disabled={busy || !fee || !key} onClick={approve}>
                {busy ? 'Sending…' : `Pay ${amountText(order)}`}
            </button>
            <button
                type="button"
                disabled={busy}
                onClick={() => guarded(async () => done(await send('decline', { id: order.id })))}
            >
                Decline
            </button>
        </>
    );
}

type Props = {
    accounts: { address: string; name: string }[];
    current: string;
    close: () => void;
    review?: () => void;
};
export default function LiveAgent({ accounts, current, close, review }: Props) {
    const client = useAtomValue(grpcClientAtom);
    const network = useAtomValue(networkConfigurationAtom);
    const isMainnet = network.genesisHash === mainnet.genesisHash;
    const others = accounts.filter((a) => a.address !== current);
    const [view, setView] = useState<View>('start');
    const [state, setState] = useState<LiveState>();
    const [name, setName] = useState('');
    const [taken, setTaken] = useState(false);
    const [instructions, setInstructions] = useState('');
    const [copied, setCopied] = useState('');
    const [payer, setPayer] = useState((others[0] ?? accounts[0]).address);
    const [limits, setLimits] = useState<Record<string, Draft>>({ CCD: starter });
    const [asset, setAsset] = useState('CCD');
    const [anyone, setAnyone] = useState(true);
    const [list, setList] = useState('');
    const [days, setDays] = useState('30');
    const [rules, setRules] = useState<LiveRules>();
    const [selected, pick] = useState<LiveOrder>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [offline, setOffline] = useState('');
    const gate = useRef(false);
    const paying = useRef(false);
    const dialog = useRef<HTMLDialogElement>(null);
    const grant = state?.grant ?? undefined;
    const usable = grant && grant.network === network.genesisHash && accounts.some((a) => a.address === grant.payer);
    const info: AccountInfo | undefined = useAsyncMemo(
        () => client.getAccountInfo(AccountAddress.fromBase58(grant?.payer ?? payer)),
        () => undefined,
        [client, grant?.payer ?? payer, view === 'home', state?.epoch]
    );

    function go(page: View) {
        setView(page);
        setError('');
        if (dialog.current) dialog.current.scrollTop = 0;
    }
    async function run(task: () => Promise<void> | void) {
        if (gate.current) return;
        gate.current = true;
        setBusy(true);
        setError('');
        try {
            await task();
        } catch (e) {
            setError(messageOf(e));
        } finally {
            gate.current = false;
            setBusy(false);
        }
    }
    // A rejected form keeps its message until the owner changes the input.
    useEffect(() => setError(''), [limits, anyone, list, days]);

    const epoch = state?.epoch;
    const send = useCallback(
        async (op: string, args: Record<string, unknown> = {}) => {
            const bound = ['configure', 'claim', 'signed', 'decline', 'revoke'].includes(op);
            const next = await callCompanion(op, bound ? { epoch, ...args } : args);
            setState(next);
            return next;
        },
        [epoch]
    );

    useEffect(() => {
        const node = dialog.current;
        node?.showModal();
        let cancelled = false;
        (async () => {
            liveInstructions().then(setInstructions, () => setError('Cannot prepare the instructions.'));
            if (!hostReady()) return;
            const next = await callCompanion('status').catch(() => undefined);
            if (cancelled || !next?.grant) return;
            setState(next);
            go('home');
        })().catch(() => setError('Cannot read the saved connection.'));
        return () => {
            cancelled = true;
            node?.close();
        };
    }, []);

    function reviewPermissions() {
        setRules({
            assets: Object.fromEntries(Object.entries(limits).map(([a, d]) => [a, toCaps(a, d)])),
            recipients: anyone ? null : parseRecipients(list),
            expires: Number(days) ? Date.now() + Number(days) * 86400000 : 0,
        });
        go('confirm');
    }
    // Wait for the agent to finish its setup, then show its request.
    const waiting = view === 'start' && !grant && hostReady();
    useEffect(() => {
        if (!waiting) return undefined;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        async function look() {
            const found = await findRequest().catch(() => undefined);
            if (stopped) return;
            if (found?.requested) {
                setName(found.requested);
                setTaken(found.connected);
                reviewPermissions();
            } else timer = setTimeout(look, LOOKUP_INTERVAL);
        }
        look();
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, [waiting]);

    // Keep the inbox current and reconcile sent payments with the chain while the dialog is open.
    const watching = Boolean(usable) && ['home', 'activity', 'receipt'].includes(view);
    useEffect(() => {
        if (!watching) return undefined;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        async function tick() {
            try {
                let next = await callCompanion('status');
                for (const order of next.orders.filter((o) => o.status === 'submitted')) {
                    // eslint-disable-next-line no-await-in-loop
                    const outcome = await readOutcome(client, order).catch(() => undefined);
                    // eslint-disable-next-line no-await-in-loop
                    if (outcome) next = await callCompanion('settle', { id: order.id, ...outcome });
                }
                if (stopped || paying.current) return;
                setOffline('');
                setState(next);
                pick((old) => next.orders.find((o) => o.id === old?.id) ?? old);
            } catch (e) {
                if (!stopped) setOffline(messageOf(e));
            } finally {
                if (!stopped) timer = setTimeout(tick, REFRESH_INTERVAL);
            }
        }
        tick();
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, [watching, client]);

    function button(text: string, fn: () => void | Promise<void>, primary = false, disabled = false) {
        return (
            <button
                type="button"
                className={primary ? 'aw-primary' : ''}
                disabled={busy || disabled}
                onClick={() => run(fn)}
            >
                {text}
            </button>
        );
    }
    const jump = (title: string, page: View, primary = false) => button(title, () => go(page), primary);
    function show(order: LiveOrder) {
        pick(order);
        go(order.status === 'pending' ? 'review' : 'receipt');
    }
    function edit() {
        if (grant) {
            setLimits(Object.fromEntries(Object.entries(grant.rules.assets).map(([a, c]) => [a, toDraft(c)])));
            setAnyone(grant.rules.recipients === null);
            setList(grant.rules.recipients?.join('\n') ?? '');
        }
        setAsset('CCD');
        go('limits');
    }
    const pending = state?.orders.find((o) => o.status === 'pending');
    const stuck = state?.orders.find((o) => o.status === 'approved');
    const heldTokens = info?.accountTokens.map((t) => ({ id: t.id.toString(), decimals: t.state.balance.decimals }));
    const addable = heldTokens?.filter((t) => !limits[t.id]) ?? [];
    const active = grant && !grant.paused && (!grant.rules.expires || grant.rules.expires > Date.now());

    function body() {
        switch (view) {
            case 'start':
                return (
                    <>
                        <section className="aw-hero">
                            <Robot />
                            <h3>Your agent does the setup</h3>
                            <p>Copy the instructions and paste them into the AI agent on this computer.</p>
                        </section>
                        {button(
                            copied || 'Copy instructions',
                            async () => {
                                try {
                                    await navigator.clipboard.writeText(instructions);
                                } catch {
                                    throw new Error('Could not copy. Open the instructions below and copy them.');
                                }
                                setCopied('Copied. Copy again');
                                if (!hostReady()) await allowHost('live');
                            },
                            true,
                            !instructions
                        )}
                        <section>
                            <ol>
                                <li>
                                    Paste them into Claude Desktop (Code tab), ChatGPT Desktop, Antigravity or another
                                    agent that can run commands.
                                </li>
                                <li>Let the agent finish. It may ask before it runs a command.</li>
                                <li>Come back here and approve the connection.</li>
                            </ol>
                        </section>
                        {!grant && copied && <small role="status">Waiting for your agent…</small>}
                        <details>
                            <summary>Read the instructions</summary>
                            <code>{instructions}</code>
                        </details>
                        <small>
                            Your agent can only ask to pay. You approve each payment here, and your keys stay in this
                            wallet.
                        </small>
                        {review && button('Open offline review', review)}
                    </>
                );
            case 'limits':
                return (
                    <>
                        <label>
                            Asset
                            <select value={asset} onChange={(e) => setAsset(e.target.value)}>
                                {Object.keys(limits).map((a) => (
                                    <option key={a}>{a}</option>
                                ))}
                            </select>
                        </label>
                        <div className="aw-grid">
                            {(['per', 'daily', 'total', 'count'] as const).map((field, i) => (
                                <Amount
                                    key={asset + field}
                                    label={['Per payment', 'Daily limit', 'Lifetime limit', 'Payments / day'][i]}
                                    value={limits[asset][field]}
                                    change={(v) => setLimits({ ...limits, [asset]: { ...limits[asset], [field]: v } })}
                                />
                            ))}
                        </div>
                        <small>Zero blocks spending. Daily limits reset at midnight UTC.</small>
                        {addable.length > 0 && (
                            <label>
                                Add a token
                                <select
                                    value=""
                                    onChange={(e) => {
                                        const token = addable.find((t) => t.id === e.target.value);
                                        if (!token) return;
                                        setLimits({ ...limits, [token.id]: blank(token.decimals) });
                                        setAsset(token.id);
                                    }}
                                >
                                    <option value="">Choose a token held by the payer</option>
                                    {addable.map((t) => (
                                        <option key={t.id}>{t.id}</option>
                                    ))}
                                </select>
                            </label>
                        )}
                        <label>
                            Recipients
                            <select
                                value={anyone ? 'any' : 'some'}
                                onChange={(e) => setAnyone(e.target.value === 'any')}
                            >
                                <option value="some">Only these accounts</option>
                                <option value="any">Any account</option>
                            </select>
                        </label>
                        {!anyone && (
                            <label>
                                Concordium addresses, comma separated
                                <input value={list} onChange={(e) => setList(e.target.value)} />
                            </label>
                        )}
                        <label>
                            Access ends after
                            <select value={days} onChange={(e) => setDays(e.target.value)}>
                                <option value="1">1 day</option>
                                <option value="7">7 days</option>
                                <option value="30">30 days</option>
                                <option value="0">Until revoked</option>
                            </select>
                        </label>
                        {button('Continue', reviewPermissions, true)}
                    </>
                );
            case 'confirm':
                return (
                    rules && (
                        <>
                            {!usable && (
                                <section className="aw-hero">
                                    <Robot />
                                    <h3>{name} wants to connect</h3>
                                    <p>
                                        It runs on this computer. It can ask to pay, and you approve each payment here.
                                    </p>
                                </section>
                            )}
                            {!usable && (
                                <label>
                                    Pay from
                                    <select value={payer} onChange={(e) => setPayer(e.target.value)}>
                                        {accounts.map((a) => (
                                            <option value={a.address} key={a.address}>
                                                {a.name ? `${a.name} · ${short(a.address)}` : short(a.address)}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            )}
                            <section>
                                <Row title="Network">{isMainnet ? 'Mainnet · real funds' : 'Testnet'}</Row>
                                {usable && <Row title="Pays from">{short(grant.payer)}</Row>}
                                {Object.entries(rules.assets).map(([a, c]) => (
                                    <React.Fragment key={a}>
                                        <Row title="Per payment, up to">
                                            {fromUnits(c.per, c.decimals)} {a}
                                        </Row>
                                        <Row title="Per day, up to">
                                            {fromUnits(c.daily, c.decimals)} {a} · {c.count} payments
                                        </Row>
                                        <Row title="In total, up to">
                                            {fromUnits(c.total, c.decimals)} {a}
                                        </Row>
                                    </React.Fragment>
                                ))}
                                <Row title="Recipients">{rules.recipients?.map(short).join(', ') || 'Any account'}</Row>
                                <Row title="Access ends">
                                    {rules.expires
                                        ? new Date(rules.expires).toLocaleDateString()
                                        : 'When you revoke it'}
                                </Row>
                            </section>
                            {!usable && taken && <small>This replaces the permissions this computer has now.</small>}
                            {button(
                                usable ? 'Save permissions' : 'Approve connection',
                                async () => {
                                    const { client: agent, epoch: fresh } =
                                        usable && state ? state : await send('pair');
                                    await send('configure', {
                                        epoch: fresh,
                                        profile: {
                                            name: usable ? grant.name : name,
                                            payer: usable ? grant.payer : payer,
                                            network: network.genesisHash,
                                            client: agent,
                                            rules,
                                        },
                                    });
                                    go('home');
                                },
                                true
                            )}
                            <div className="aw-grid">
                                {jump('Change limits', 'limits')}
                                {usable ? jump('Cancel', 'home') : button('Not now', close)}
                            </div>
                        </>
                    )
                );
            case 'home':
                if (!usable)
                    return (
                        <>
                            <p>
                                {grant?.name} is connected to an account on another network or in another wallet. Switch
                                back to it, or let the agent use this one instead.
                            </p>
                            {button(
                                `Use it on ${isMainnet ? 'Mainnet' : 'Testnet'}`,
                                () => {
                                    setName(grant?.name ?? '');
                                    setTaken(true);
                                    reviewPermissions();
                                },
                                true
                            )}
                            {jump('Revoke access', 'revoke')}
                        </>
                    );
                return (
                    <>
                        <section className="aw-hero">
                            <div className="aw-row">
                                <Robot />
                                <strong>{active ? 'You approve each payment' : 'Paused'}</strong>
                            </div>
                            <h3>{grant.name}</h3>
                            <code>{grant.payer}</code>
                        </section>
                        {offline && <p role="alert">{offline} Trying again.</p>}
                        {pending && button(`Review ${amountText(pending)}`, () => show(pending), true)}
                        {stuck && button('Check unsent payment', () => show(stuck))}
                        <section>
                            {info && <Row title="CCD available">{microCcd(info.accountAvailableBalance)}</Row>}
                            {Object.entries(grant.rules.assets).map(([a, c]) => (
                                <Row title={`${a} today`} key={a}>
                                    {fromUnits(state?.books[a]?.today ?? '0', c.decimals)} /{' '}
                                    {fromUnits(c.daily, c.decimals)}
                                </Row>
                            ))}
                        </section>
                        {!pending && active && <small>No request waiting. New ones appear here automatically.</small>}
                        <div className="aw-grid">
                            {jump('Activity', 'activity')}
                            {button('Edit limits', edit)}
                            {jump('Setup instructions', 'start')}
                            {jump('Revoke access', 'revoke')}
                        </div>
                        {grant.paused
                            ? button(
                                  'Resume with the same limits',
                                  async () => {
                                      const { paused, ...profile } = grant;
                                      await send('configure', { profile });
                                  },
                                  true
                              )
                            : button('Pause agent', async () => {
                                  await send('lock');
                              })}
                    </>
                );
            case 'review':
                return (
                    selected &&
                    grant && (
                        <Review
                            key={selected.id}
                            order={selected}
                            payer={grant.payer}
                            grant={grant}
                            send={send}
                            onBusy={(value) => {
                                paying.current = value;
                                setBusy(value);
                            }}
                            done={(next) => {
                                const order = next?.orders.find((o) => o.id === selected.id);
                                if (order) show(order);
                                else go('activity');
                            }}
                        />
                    )
                );
            case 'receipt':
                return (
                    selected && (
                        <>
                            <section className="aw-hero">
                                <small>{statusText[selected.status].toUpperCase()}</small>
                                <h3>{amountText(selected)}</h3>
                                <code>{selected.payTo}</code>
                            </section>
                            <section>
                                <Row title="Payer">{short(selected.payer)}</Row>
                                <Row title="Order">{short(selected.order)}</Row>
                                <small>{selected.origin}</small>
                                {selected.hash && (
                                    <>
                                        <small>Transaction</small>
                                        <code>{selected.hash}</code>
                                        <a
                                            href={`${network.ccdScanUrl}transactions?dcount=1&dentity=transaction&dhash=${selected.hash}`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                        >
                                            View on CCDScan ↗
                                        </a>
                                    </>
                                )}
                                {selected.reason && <p>{reasonText[selected.reason] ?? selected.reason}</p>}
                            </section>
                            {selected.status === 'submitted' && (
                                <p>Do not pay again. The wallet keeps checking and updates this page.</p>
                            )}
                            {selected.status === 'approved' && (
                                <>
                                    <p>The wallet closed before this payment was signed. Nothing was sent.</p>
                                    {button('Release the reserved amount', async () => {
                                        const next = await send('release', { id: selected.id });
                                        const order = next.orders.find((o) => o.id === selected.id);
                                        if (order) show(order);
                                    })}
                                </>
                            )}
                            {jump('Done', 'home', true)}
                        </>
                    )
                );
            case 'activity':
                return (
                    <>
                        {!state?.orders.length && <p>No payments yet.</p>}
                        {state?.orders.map((o) => (
                            <button type="button" key={o.id} onClick={() => show(o)}>
                                <Row title={statusText[o.status]}>{amountText(o)}</Row>
                                <small>{o.origin}</small>
                            </button>
                        ))}
                        {jump('Back', 'home')}
                    </>
                );
            case 'revoke':
                return (
                    <>
                        <p>
                            Disconnect the agent. It cannot ask for payments until you approve it again. Spending
                            history stays on this computer. Payments already sent cannot be recalled.
                        </p>
                        {button(
                            'Revoke connection',
                            async () => {
                                await send('revoke');
                                setState(undefined);
                                setLimits({ CCD: starter });
                                setAnyone(true);
                                setList('');
                                setCopied('');
                                go('start');
                            },
                            true
                        )}
                        {jump('Cancel', 'home')}
                    </>
                );
            default:
                return null;
        }
    }
    let fallback: View = 'start';
    if (usable) fallback = 'home';
    else if (view === 'limits') fallback = 'confirm';
    else if (grant) fallback = 'home';
    const shut = () => {
        if (!paying.current) close();
    };
    return createPortal(
        <dialog
            className="aw"
            aria-labelledby="aw-heading"
            ref={dialog}
            onCancel={(e) => {
                e.preventDefault();
                shut();
            }}
        >
            <div className="aw-top">
                <span>AGENT WALLET · {isMainnet ? 'MAINNET' : 'TESTNET'}</span>
                <button type="button" aria-label="Close agent wallet" onClick={shut}>
                    ×
                </button>
            </div>
            <h2 id="aw-heading">{views[view]}</h2>
            {body()}
            {error && <p role="alert">{error}</p>}
            {view !== fallback && view !== 'confirm' && (
                <button className="aw-return" type="button" disabled={busy} onClick={() => go(fallback)}>
                    {fallback === 'home' ? 'Return to dashboard' : 'Back'}
                </button>
            )}
        </dialog>,
        document.body
    );
}
