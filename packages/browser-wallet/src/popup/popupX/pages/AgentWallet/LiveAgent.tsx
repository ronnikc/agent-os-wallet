import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAtomValue } from 'jotai';
import { AccountAddress, AccountInfo, CcdAmount } from '@concordium/web-sdk';
import { grpcClientAtom, networkConfigurationAtom } from '@popup/store/settings';
import { InternalMessageType } from '@messaging';
import { popupMessageHandler } from '@popup/shared/message-handler';
import { usePrivateKey } from '@popup/shared/utils/account-helpers';
import { useDecryptedSeedPhrase } from '@popup/shared/utils/seed-phrase-helpers';
import { useGetTransactionFee, useTransactionSubmit } from '@popup/shared/utils/transaction-helpers';
import { mainnet } from '@shared/constants/networkConfiguration';
import { chainLink, getBalance, isUsdcAsset, USDC_DECIMALS, UsdcAsset, usdcNetworks } from '@shared/usdc';
import { allowHost, hostReady } from './host';
import {
    AgentError,
    AutomaticRequest,
    AutomaticState,
    callCompanion,
    Connection,
    forgetAgent,
    exclusive,
    LiveCaps,
    findRequests,
    inEuro,
    isRemote,
    loadAgents,
    newRemote,
    liveInstructions,
    LiveGrant,
    LiveOrder,
    LiveRequest,
    LiveRules,
    LiveState,
    parseRecipients,
    paymentTransaction,
    preflight,
    release,
    reportFees,
    sameAccount,
    settle,
} from './live';
import { appName, askRelay, defaultRelay, RelayStatus, reloadHint } from './relay';
import Identity, { explorerLink } from './Identity';
import { AgentId, isComplete, loadIds, prefer } from './agentId';
import { fromUnits, short, toUnits } from './model';
import { registryOf } from './registry';
import { Amount, Robot, Row } from './parts';
import {
    agentAccounts,
    assetName,
    assetTitle,
    checkUsdc,
    openBefore,
    isUsdc,
    networkOf,
    payerOf,
    paysUsdc,
    usedAccounts,
} from './usdc';

const views = {
    agents: 'Your agents',
    identity: 'Agent ID',
    gone: 'No answer',
    account: 'An account for this agent',
    start: 'Where is your agent?',
    local: 'Agent on this computer',
    cloud: 'Agent in a browser tab or on a phone',
    limits: 'Spending limits',
    confirm: 'Permissions',
    funds: 'Money for your agent',
    home: 'Agent wallet',
    review: 'Approve payment',
    receipt: 'Payment details',
    activity: 'Activity',
    revoke: 'Revoke access',
    unlock: 'Automatic payments',
};
type View = keyof typeof views;
const REFRESH_INTERVAL = 4000;
const LOOKUP_INTERVAL = 2000;
const REPORT_FEES_EVERY = 60000;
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
const statusOf = (o: LiveOrder) =>
    isUsdc(o) && o.status === 'submitted' ? 'Signed, waiting for the service' : statusText[o.status];
const reasonText: Record<string, string> = {
    rejected: 'The chain rejected the transaction. The network fee may have been charged.',
    not_included: 'It expired before it reached a block.',
    not_signed: 'The payment was stopped before it was sent.',
    over_limit: 'The payment and its network fee are above a limit.',
    network_fee_over_limit: 'The network fee takes this payment above a limit.',
    insufficient_funds: 'The account does not hold enough for the payment and the network fee.',
    unknown_recipient: 'The recipient account does not exist on this network or is not allowed.',
};
const microCcd = (amount: CcdAmount.Type) => `${fromUnits(amount.microCcdAmount.toString(), 6)} CCD`;
const amountText = (o: LiveOrder) => `${fromUnits(o.amount, o.decimals)} ${assetName(o.asset)}`;
const DAY = 86400000;
/** Below 10 CCD, network fees alone use up the account after a few payments. */
const lowBalance = BigInt(10000000);
const sameRecipient = (a: LiveOrder, b: LiveOrder) => sameAccount(a.payTo, b.payTo);
const known = (order: LiveOrder, orders: LiveOrder[] = []) =>
    orders.some((o) => o.id !== order.id && o.status === 'finalized' && sameRecipient(o, order));
/** An agent or a relay can ask twice for the same purchase under another order ID. Only the owner can tell. */
const paidBefore = (order: LiveOrder, orders: LiveOrder[] = []) => {
    const paid = orders.filter(
        (o) =>
            o.id !== order.id &&
            ['submitted', 'finalized'].includes(o.status) &&
            sameRecipient(o, order) &&
            o.created > Date.now() - DAY
    );
    return paid.find((o) => o.asset === order.asset && o.amount === order.amount) ?? paid[0];
};
async function automatic(request: AutomaticRequest): Promise<AutomaticState> {
    const reply: AutomaticState | undefined = await popupMessageHandler.sendInternalMessage(
        InternalMessageType.AgentWallet,
        request
    );
    if (!reply) throw new Error(reloadHint);
    if (reply.error) throw new Error(reply.error);
    return reply;
}
const messageOf = (e: unknown) => {
    if (e instanceof AgentError && e.kind === 'companion' && e.code && reasonText[e.code]) return reasonText[e.code];
    return e instanceof Error && e.message ? e.message : 'Unable to complete this step.';
};

type Draft = { per: string; daily: string; total: string; count: string; decimals: number };
const blank = (decimals: number): Draft => ({ per: '0', daily: '0', total: '0', count: '0', decimals });
// A small budget to start with. The owner approves every payment unless they choose automatic payments.
const starter: Draft = { per: '100', daily: '500', total: '2000', count: '10', decimals: 6 };
// Nobody checks an automatic payment first, so start with the cost of a few small ones.
const automaticStarter: Draft = { ...starter, per: '10', daily: '50', total: '100' };
// Most x402 services cost a few cents.
const usdcStarter: Draft = { per: '1', daily: '5', total: '20', count: '20', decimals: USDC_DECIMALS };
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
        throw new Error(
            `Check the ${assetName(asset)} limits. Per payment ≤ daily ≤ lifetime, and up to 999 payments a day.`
        );
    return { decimals: d.decimals, per, daily, total, count: Number(d.count) };
}

/** One CCD is worth little, so the number alone looks like a high fee. Test CCD has no value. */
function Fee({ value }: { value: bigint }) {
    const client = useAtomValue(grpcClientAtom);
    const network = useAtomValue(networkConfigurationAtom);
    const [euro, setEuro] = useState('');
    useEffect(() => {
        let stopped = false;
        setEuro('');
        if (network.genesisHash === mainnet.genesisHash)
            client.getBlockChainParameters().then(
                (p) => !stopped && setEuro(inEuro(value, p.microGTUPerEuro)),
                () => undefined
            );
        return () => {
            stopped = true;
        };
    }, [client, network.genesisHash, value]);
    return (
        <>
            {fromUnits(value.toString(), 6)} CCD{euro && ` (${euro})`}
        </>
    );
}

type ReviewProps = {
    order: LiveOrder;
    earlier?: LiveOrder;
    /** The request passed through a relay, and the owner did not name or recently pay this account. */
    unfamiliar: boolean;
    payer: string;
    grant: LiveGrant;
    send: (op: string, args?: Record<string, unknown>) => Promise<LiveState>;
    done: (state?: LiveState) => void;
    onBusy: (busy: boolean) => void;
};
/** One step at a time, with its progress and its error. */
function useGuard(onBusy: (busy: boolean) => void) {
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
    return { busy, error, guarded };
}

function UsdcExplorerLink({ genesisHash, order }: { genesisHash: string; order: LiveOrder }) {
    const chain = networkOf(genesisHash, order.asset);
    return chain ? (
        <a href={chainLink(chain, 'address', order.payer)} target="_blank" rel="noopener noreferrer">
            View the account on the chain explorer ↗
        </a>
    ) : null;
}

/** The same approval for USDC. The wallet signs, the agent hands the payment to the shop. */
function ReviewUsdc({ agent, order, earlier, unfamiliar, grant, send, done, onBusy }: ReviewProps & { agent: string }) {
    const client = useAtomValue(grpcClientAtom);
    const { genesisHash } = useAtomValue(networkConfigurationAtom);
    const seed = useDecryptedSeedPhrase();
    const { busy, error, guarded } = useGuard(onBusy);
    const approve = () =>
        guarded(() =>
            exclusive(async () => {
                if (!seed) throw new Error('The payer account is not ready. Try again in a moment.');
                const open = openBefore(order, (await send('status')).orders);
                const over = await Promise.all(open.map((o) => settle(agent, client, o)));
                if (over.some((state) => !state))
                    throw new Error('The last payment on NEAR is still open. Try again in a minute.');
                const accounts = await agentAccounts(seed, grant.payer);
                const sign = await checkUsdc(genesisHash, order, grant);
                await send('claim', { id: order.id, fee: '0' });
                try {
                    await send('signed', {
                        id: order.id,
                        ...sign(accounts),
                    });
                } catch {
                    // If the companion did record the signature, it refuses this and the chain decides.
                    await send('release', { id: order.id }).catch(() => undefined);
                }
                done(await send('status'));
            })
        );
    return (
        <>
            <section className="aw-hero">
                <small>
                    {genesisHash === mainnet.genesisHash ? 'REAL FUNDS' : 'TEST MONEY'} ·{' '}
                    {networkOf(genesisHash, order.asset)?.name.toUpperCase()}
                </small>
                <h3>{amountText(order)}</h3>
                <small>To</small>
                <code>{order.payTo}</code>
            </section>
            <section>
                <Row title="From">{short(order.payer)}</Row>
                <Row title="Network fee">None, the shop pays it</Row>
                <Row title="Order">{short(order.order)}</Row>
                <Row title="Expires">{new Date(order.expires).toLocaleTimeString()}</Row>
                <small>Service named by the agent. The wallet cannot verify it.</small>
                <code>{order.origin}</code>
            </section>
            {earlier && (
                <p role="alert">
                    You already sent {amountText(earlier)} to this account at{' '}
                    {new Date(earlier.created).toLocaleTimeString()}. Pay again only if you bought something twice.
                </p>
            )}
            {unfamiliar && (
                <p role="alert">
                    You have no recent payment to this account. A relay passed this request on. Compare the address
                    above with the one that the service shows you.
                </p>
            )}
            <p>The agent gets a payment for exactly this amount and recipient. It cannot be reversed.</p>
            {error && <p role="alert">{error}</p>}
            <button type="button" className="aw-primary" disabled={busy || !seed} onClick={approve}>
                {busy ? 'Signing…' : `Pay ${amountText(order)}`}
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

/** Mounted per order, so a refresh can never swap the payment under the approve button. */
function Review({ order, earlier, unfamiliar, payer, grant, send, done, onBusy }: ReviewProps) {
    const client = useAtomValue(grpcClientAtom);
    const network = useAtomValue(networkConfigurationAtom);
    const transaction = useRef(paymentTransaction(order)).current;
    const fee = useGetTransactionFee()(transaction.type, transaction.payload);
    const submit = useTransactionSubmit(AccountAddress.fromBase58(payer), transaction.type);
    const key = usePrivateKey(payer);
    const { busy, error, guarded } = useGuard(onBusy);
    const approve = () =>
        guarded(() =>
            exclusive(async () => {
                if (!fee || !key) throw new Error('The payer account is not ready. Try again in a moment.');
                await preflight(client, network.genesisHash, payer, order, fee, grant);
                await send('claim', { id: order.id, fee: fee.microCcdAmount.toString() });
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
            })
        );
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
                <Row title="Network fee">{fee ? <Fee value={fee.microCcdAmount} /> : 'Calculating…'}</Row>
                <Row title="Order">{short(order.order)}</Row>
                <Row title="Expires">{new Date(order.expires).toLocaleTimeString()}</Row>
                <small>Merchant named by the agent. The wallet cannot verify it.</small>
                <code>{order.origin}</code>
            </section>
            {earlier && (
                <p role="alert">
                    You already sent {amountText(earlier)} to this account at{' '}
                    {new Date(earlier.created).toLocaleTimeString()}. Pay again only if you bought something twice.
                </p>
            )}
            {unfamiliar && (
                <p role="alert">
                    You have no recent payment to this account. A relay passed this request on. Compare the address
                    above with the one that the merchant shows you.
                </p>
            )}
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
    close: () => void;
    /** Chrome closed the window to ask for a permission while the owner was connecting an agent. */
    resume?: boolean;
    review?: () => void;
    create: () => void;
    /** Open the page of the wallet that sends CCD from one account of the owner to the other. */
    fund: (from: string, to: string) => void;
    /** Opens the page that shows the account of the agent on this network. */
    receive: (asset: UsdcAsset, to: string) => void;
};
type AgentProps = Props & {
    /** The connected agent on this page. Without it the page connects a new one. */
    agent?: string;
    /** All connected agents. */
    agents: Connection[];
    /** Read the connected agents again after a change. */
    reload: () => Promise<void>;
    /** Show the list of agents, one of them, or the steps for a new one. */
    open: (to: 'list' | 'new' | string) => void;
};
function LiveAgent(props: AgentProps) {
    const { agent: shown, agents, open, reload, accounts: all, close, resume, review, create, fund, receive } = props;
    const client = useAtomValue(grpcClientAtom);
    const network = useAtomValue(networkConfigurationAtom);
    const registry = registryOf(network.genesisHash);
    const isMainnet = network.genesisHash === mainnet.genesisHash;
    /** The agent that this page is about. A new one gets its ID when it asks to connect. */
    const [id, setId] = useState(shown);
    const others = agents.filter((a) => a.id !== id);
    const takenBy = (address: string) =>
        others.find((a) => a.grant?.network === network.genesisHash && a.grant.payer === address)?.grant;
    /** Each agent pays from its own account, so that its limits and its history stay its own. */
    const accounts = all.filter((a) => !takenBy(a.address));
    const [view, setView] = useState<View>('start');
    const [state, setState] = useState<LiveState>();
    const [ids, setIds] = useState<AgentId[]>([]);
    const [name, setName] = useState('');
    const [loaded, setLoaded] = useState(false);
    const [taken, setTaken] = useState(false);
    const connection = agents.find((a) => a.id === shown);
    /** The agents on this computer that already asked to connect. */
    const [callers, setCallers] = useState<LiveRequest[]>([]);
    const [instructions, setInstructions] = useState('');
    const [copied, setCopied] = useState('');
    const [payer, setPayer] = useState(connection?.grant?.payer ?? (accounts[accounts.length - 1] ?? all[0]).address);
    /** The Agent ID that the owner picked for the next connection. */
    const [chosen, choose] = useState<string>();
    /** The connected agent gets another Agent ID with another account. Until that is approved, nothing changes. */
    const [switching, setSwitching] = useState(false);
    const [limits, setLimits] = useState<Record<string, Draft>>({ CCD: starter });
    const [asset, setAsset] = useState('CCD');
    const [anyone, setAnyone] = useState(true);
    const [list, setList] = useState('');
    const [days, setDays] = useState('30');
    const [auto, setAuto] = useState(false);
    const [session, setSession] = useState<AutomaticState>({ active: false });
    const [passcode, setPasscode] = useState('');
    const [rules, setRules] = useState<LiveRules>();
    const [selected, pick] = useState<LiveOrder>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [offline, setOffline] = useState('');
    const [relay, setRelay] = useState<RelayStatus>({});
    const [outdated, setOutdated] = useState(false);
    const [relayAddress, setRelayAddress] = useState(defaultRelay);
    const [code, setCode] = useState('');
    const gate = useRef(false);
    const paying = useRef(false);
    const dialog = useRef<HTMLDialogElement>(null);
    const grant = state?.grant ?? undefined;
    const usable =
        !switching && grant && grant.network === network.genesisHash && all.some((a) => a.address === grant.payer);
    const holder = switching ? payer : grant?.payer ?? payer;
    const link = id ? relay.connected?.[id] : undefined;
    /** The agent is outside this computer, connected or about to be. */
    const remote = (!grant && relay.asking) || link;
    const [balance, setBalance] = useState<{ holder: string; info: AccountInfo }>();
    // An answer about another account can arrive late. Never show it for this one.
    const info = balance?.holder === holder ? balance.info : undefined;
    // The owner of the ID fills up the agent's account. Without an ID it is the first other account.
    const source =
        ids.find((i) => i.token && i.payer === holder && i.owner !== holder && all.some((a) => a.address === i.owner))
            ?.owner ?? all.find((a) => a.address !== holder)?.address;
    // An agent that pays only in USDC needs no CCD.
    const needsCcd = Object.keys(grant?.rules.assets ?? {}).some((a) => !isUsdcAsset(a));
    const isLow = needsCcd && info && info.accountAvailableBalance.microCcdAmount < lowBalance;
    useEffect(() => {
        let stopped = false;
        client.getAccountInfo(AccountAddress.fromBase58(holder)).then(
            (next) => !stopped && setBalance({ holder, info: next }),
            () => undefined
        );
        return () => {
            stopped = true;
        };
    }, [client, holder, view === 'home', state?.epoch]);
    const chains = usdcNetworks(network.genesisHash);
    const seed = useDecryptedSeedPhrase();
    const usdcAssets = Object.keys(grant?.rules.assets ?? {})
        .filter(isUsdcAsset)
        .join();
    const [heldUsdc, setHeldUsdc] = useState<Partial<Record<UsdcAsset, bigint>>>({});
    useEffect(() => {
        let stopped = false;
        setHeldUsdc({});
        if (grant && ['home', 'funds'].includes(view))
            chains
                .filter(({ asset: a }) => usdcAssets.split(',').includes(a))
                .forEach((chain) =>
                    getBalance(chain, payerOf(grant, chain.asset) ?? '').then(
                        ({ usdc }) => !stopped && setHeldUsdc((held) => ({ ...held, [chain.asset]: usdc })),
                        () => undefined
                    )
                );
        return () => {
            stopped = true;
        };
    }, [
        chains,
        grant?.base,
        grant?.sol,
        grant?.near,
        usdcAssets,
        ['home', 'funds'].includes(view),
        state?.orders[0]?.status,
    ]);

    function go(page: View) {
        setView(page);
        if (!['limits', 'confirm'].includes(page)) setSwitching(false);
        setError('');
        setPasscode('');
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
    useEffect(() => setError(''), [limits, anyone, list, days, auto, name, passcode, code, relayAddress]);

    function askLimits(host: string) {
        setName(appName(host));
        go('limits');
    }
    const epoch = state?.epoch;
    const send = useCallback(
        async (op: string, args: Record<string, unknown> = {}, target = id) => {
            if (!target) throw new Error('Connect your agent first.');
            // Stop at once, even when the companion does not answer.
            if (['configure', 'lock', 'revoke'].includes(op))
                setSession(await automatic({ action: 'stop', agent: target }));
            const bound = ['configure', 'claim', 'signed', 'decline', 'revoke'].includes(op);
            const next = await callCompanion(target, op, bound ? { epoch, ...args } : args);
            // The answer to a revoke is empty. This page then closes.
            setState(op === 'revoke' ? undefined : next);
            return next;
        },
        [epoch, id]
    );

    useEffect(() => {
        const node = dialog.current;
        node?.showModal();
        let cancelled = false;
        (async () => {
            liveInstructions().then(setInstructions, () => setError('Cannot prepare the instructions.'));
            const saved = await loadIds(network.genesisHash);
            const cloud = await askRelay({ action: 'status' }).catch((e): RelayStatus => {
                setOutdated(messageOf(e) === reloadHint);
                return {};
            });
            const next =
                id && (isRemote(id) || hostReady())
                    ? await callCompanion(id, 'status').catch((e) => {
                          setOffline(messageOf(e));
                          return undefined;
                      })
                    : undefined;
            if (cancelled) return;
            setRelay(cloud);
            const [used] = Object.entries(cloud.connected ?? {}).sort(([a]) => (a === id ? -1 : 1));
            if (used) setRelayAddress(used[1].url);
            setIds(saved);
            if (id && !next?.grant) {
                go('gone');
                return;
            }
            const ready = saved.find((i) => isComplete(i) && accounts.some((a) => a.address === i.payer));
            // Never suggest the account of the owner for one more agent.
            const spare = accounts.filter(
                ({ address }) =>
                    address !== all[0].address && !saved.some((i) => i.owner === address && i.payer !== address)
            );
            if (!id)
                setPayer(ready?.payer ?? (spare[spare.length - 1] ?? accounts[accounts.length - 1] ?? all[0]).address);
            if (!next?.grant) {
                // The owner left to look up a recipient after the code was accepted.
                if (cloud.asking) {
                    askLimits(cloud.asking.host);
                    return;
                }
                // A new agent gets its ID first. The owner can skip that.
                if (!ready && !resume) go(agents.length && !spare.length ? 'account' : 'identity');
                // Chrome asks for its permission while the owner sets up an agent on this computer.
                if (resume) go('local');
                return;
            }
            setState(next);
            setSession(await automatic({ action: 'status', agent: id as string }));
            go('home');
        })()
            .catch(() => setError('Cannot read the saved connection.'))
            .finally(() => setLoaded(true));
        return () => {
            cancelled = true;
            node?.close();
        };
    }, []);

    function showTerms() {
        setRules({
            assets: Object.fromEntries(Object.entries(limits).map(([a, d]) => [a, toCaps(a, d)])),
            recipients: anyone ? null : parseRecipients(list),
            expires: Number(days) ? Date.now() + Number(days) * 86400000 : 0,
            automatic: auto,
        });
        go('confirm');
    }
    function reviewPermissions() {
        if (!name.trim()) throw new Error('Give this agent a name.');
        showTerms();
    }
    /** An agent on this computer asks to connect. */
    function answer(caller: LiveRequest) {
        setId(caller.id);
        setName(caller.requested);
        setTaken(caller.connected);
        showTerms();
    }
    // Wait for the agent to finish its setup, then show its request.
    const waiting = loaded && ['start', 'local'].includes(view) && !grant && hostReady();
    useEffect(() => {
        if (!waiting) return undefined;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        async function look() {
            const found = await findRequests().catch((): LiveRequest[] => []);
            if (stopped) return;
            // The owner may want to connect another one, so the first page only mentions them.
            setCallers(found);
            if (found.length && view === 'local') answer(found[0]);
            else timer = setTimeout(look, LOOKUP_INTERVAL);
        }
        look();
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, [waiting, view]);

    // Keep the inbox current and reconcile sent payments with the chain while the dialog is open.
    const watching = usable && ['home', 'activity', 'receipt'].includes(view) ? id : undefined;
    useEffect(() => {
        if (!watching) return undefined;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        let reported = 0;
        async function tick() {
            try {
                const background = await automatic({ action: 'status', agent: watching as string });
                const cloud = await askRelay({ action: 'status' }).catch((): RelayStatus => ({}));
                let next = await callCompanion(watching as string, 'status');
                // The background does this itself while it pays automatically.
                // eslint-disable-next-line no-await-in-loop
                for (const order of background.active ? [] : next.orders.filter((o) => o.status === 'submitted'))
                    next = (await settle(watching as string, client, order).catch(() => undefined)) ?? next;
                if (!background.active && next.grant && Date.now() - reported > REPORT_FEES_EVERY) {
                    reported = Date.now();
                    // Only information for the agent. An earlier companion does not know it.
                    reportFees(watching as string, client, next.grant).catch(() => undefined);
                }
                if (stopped || paying.current) return;
                setOffline('');
                setSession(background);
                setRelay(cloud);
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
    /** An automatic payment needs an end date. It starts with named recipients, and the owner can allow any account. */
    function chooseMode(value: boolean) {
        setAuto(value);
        if (!value) return;
        setAnyone(false);
        setLimits((l) => (l.CCD === starter ? { ...l, CCD: automaticStarter } : l));
        setDays((d) => (d === '0' ? '30' : d));
    }
    function edit() {
        if (grant) {
            setLimits(Object.fromEntries(Object.entries(grant.rules.assets).map(([a, c]) => [a, toDraft(c)])));
            setAnyone(grant.rules.recipients === null);
            // A text field drops line breaks, which would join the addresses.
            setList(grant.rules.recipients?.join(', ') ?? '');
            setAuto(Boolean(grant.rules.automatic));
            if (grant.rules.automatic) setDays((d) => (d === '0' ? '30' : d));
            setName(grant.name);
        }
        setAsset('CCD');
        go('limits');
    }
    const finished = ids.filter((i) => isComplete(i) && accounts.some((a) => a.address === i.payer));
    function profileOf(from?: AgentId) {
        if (!from?.token || !registry) return undefined;
        return { token: from.token, contract: `<${registry.index},${registry.subindex}>`, owner: from.owner };
    }
    /** The ID that the owner picked, or the newest finished one that names this account as its payer. */
    const nextId =
        finished.find((i) => i.key === chosen && i.payer === payer) ?? finished.find((i) => i.payer === payer);
    function pickId({ key, payer: from }: AgentId) {
        choose(key);
        setPayer(from);
    }
    /** Another account means new permissions, because the wallet counts the spending of each account on its own. */
    function switchTo(next: AgentId) {
        if (!grant) return;
        if (state?.orders.some((o) => ['approved', 'submitted'].includes(o.status)))
            throw new Error('A payment is not final yet. Try again in a moment.');
        edit();
        setList(grant.rules.recipients?.filter((r) => r !== next.payer).join(', ') ?? '');
        setName(grant.name);
        pickId(next);
        setTaken(true);
        setSwitching(true);
    }
    const latest = state?.orders[0];
    const pending = state?.orders.find((o) => o.status === 'pending');
    const stuck = state?.orders.find((o) => o.status === 'approved');
    const heldTokens = info?.accountTokens.map((t) => ({ id: t.id.toString(), decimals: t.state.balance.decimals }));
    const usdcTokens = seed ? chains.map((c) => ({ id: c.asset as string, decimals: USDC_DECIMALS })) : [];
    const addable = [...usdcTokens, ...(heldTokens ?? [])].filter((t) => !limits[t.id]);
    const missingUsdc = addable.filter((t) => isUsdcAsset(t.id));
    function addTokens(tokens: typeof addable) {
        setLimits({
            ...limits,
            ...Object.fromEntries(
                tokens.map((t) => [t.id, isUsdcAsset(t.id) ? usdcStarter : blank(t.decimals)] as const)
            ),
        });
        // One new token opens, so that the owner sees its limits. Several stay short.
        setAsset(tokens.length === 1 ? tokens[0].id : '');
    }
    const payChains = chains.filter(({ asset: a }) => grant?.rules.assets[a]);
    const hasNoUsdc = payChains.length > 0 && payChains.every(({ asset: a }) => heldUsdc[a] === 0n);
    const paysItself = Boolean(grant?.rules.automatic && session.active);
    const active = grant && !grant.paused && (!grant.rules.expires || grant.rules.expires > Date.now());

    const copyInstructions = (title: string, primary = false) =>
        button(
            copied || title,
            async () => {
                try {
                    await navigator.clipboard.writeText(instructions);
                } catch {
                    throw new Error(
                        `Could not copy. ${primary ? 'Open the instructions below and copy them.' : 'Try again.'}`
                    );
                }
                setCopied('Copied. Copy again');
                if (!hostReady()) await allowHost('live');
            },
            primary,
            !instructions
        );
    function status() {
        if (!active) return 'Paused';
        if (!grant.rules.automatic) return 'You approve each payment';
        return paysItself ? 'Pays automatically' : 'Automatic payments are off';
    }
    const agentId = usable
        ? grant.agentId ?? profileOf(finished.find((i) => i.payer === grant.payer))
        : profileOf(nextId);
    const passcodeInput = (
        <label>
            Wallet passcode
            <input type="password" autoComplete="off" value={passcode} onChange={(e) => setPasscode(e.target.value)} />
        </label>
    );
    const automaticNote = (
        <small>
            The wallet keeps the key of this one account in memory while Chrome is running, also when you close this
            window. After you restart Chrome, enter your passcode here to turn it on again.
        </small>
    );

    function body() {
        switch (view) {
            case 'identity':
                return (
                    registry && (
                        <Identity
                            accounts={all}
                            payer={usable ? grant.payer : undefined}
                            suggested={payer}
                            registry={registry}
                            ids={ids}
                            change={setIds}
                            current={usable ? grant.agentId?.token : undefined}
                            user={(i) => takenBy(i.payer)?.name}
                            select={(i) => {
                                if (usable || takenBy(i.payer)) return;
                                pickId(i);
                                // Remember it, because the owner often leaves the wallet before the agent asks.
                                prefer(i.key).catch(() => undefined);
                            }}
                            next={(i) => {
                                if (takenBy(i.payer)) return undefined;
                                if (!usable)
                                    return {
                                        text: 'Connect your agent',
                                        go: async () => {
                                            // The first one in the list is the one that a new agent gets.
                                            await prefer(i.key);
                                            setIds(await loadIds(network.genesisHash));
                                            pickId(i);
                                            go('start');
                                        },
                                    };
                                if (i.token === grant.agentId?.token) return undefined;
                                if (!all.some((a) => a.address === i.payer)) return undefined;
                                const text = `Use this ID for ${grant.name}`;
                                if (i.payer !== grant.payer) return { text, go: () => switchTo(i) };
                                return {
                                    text,
                                    go: async () => {
                                        const { paused, ...profile } = grant;
                                        await send('configure', {
                                            profile: { ...profile, agentId: profileOf(i) },
                                        });
                                        await reload();
                                        go('home');
                                    },
                                };
                            }}
                            skip={usable ? undefined : () => go('start')}
                            create={create}
                        />
                    )
                );
            case 'gone':
                return (
                    connection && (
                        <>
                            <p>
                                {connection.grant?.name} is connected, but it does not answer
                                {isRemote(connection.id) ? '' : ' on this computer'}. It cannot pay anything now.
                            </p>
                            {offline && <p role="alert">{offline}</p>}
                            {button('Try again', () => open(connection.id), true)}
                            {!isRemote(connection.id) &&
                                button('Connect it again', () =>
                                    answer({
                                        id: connection.id,
                                        requested: connection.grant?.name ?? 'Agent',
                                        connected: true,
                                    })
                                )}
                            {!isRemote(connection.id) && jump('Setup instructions', 'local')}
                            {button('Remove this agent', async () => {
                                await forgetAgent(connection.id);
                                open(others.length ? 'list' : 'new');
                            })}
                        </>
                    )
                );
            case 'account':
                return (
                    <>
                        <section className="aw-hero">
                            <Robot />
                            <h3>Each agent has its own account</h3>
                            <p>
                                So the money and the limits of one agent never mix with those of another, or with yours.
                            </p>
                        </section>
                        <p>Create one more account first. Then open this page again and add the agent.</p>
                        {button('Create an account', create, true)}
                        {accounts.length > 0 && jump('Use an account that I have', 'identity')}
                    </>
                );
            case 'start':
                return (
                    <>
                        {callers.map((caller) => (
                            <React.Fragment key={caller.id}>
                                <p role="status">{caller.requested} on this computer wants to connect.</p>
                                {button(`Review ${caller.requested}`, () => answer(caller), true)}
                            </React.Fragment>
                        ))}
                        <button type="button" className="aw-choice" disabled={busy} onClick={() => go('cloud')}>
                            <strong>In a browser tab or on a phone</strong>
                            <small>Claude or ChatGPT on the web. You install nothing else.</small>
                        </button>
                        <button type="button" className="aw-choice" disabled={busy} onClick={() => go('local')}>
                            <strong>On this computer</strong>
                            <small>
                                An app that can run commands, such as Claude Code or Codex. It installs a small helper
                                program.
                            </small>
                        </button>
                        <small>
                            Your agent can only ask to pay. You approve each payment here, unless you allow automatic
                            payments. Your keys stay in this wallet.
                        </small>
                        {!grant && jump('Agent ID', 'identity')}
                        {review && button('Open offline review', review)}
                    </>
                );
            case 'local':
                return (
                    <>
                        <section className="aw-hero">
                            <Robot />
                            <h3>Your agent does the setup</h3>
                            <p>Copy the instructions and paste them into the AI agent on this computer.</p>
                        </section>
                        {copyInstructions('Copy instructions', true)}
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
                        {!grant && jump('My agent is in a browser tab or on a phone', 'cloud')}
                        {!grant && copied && <small role="status">Waiting for your agent…</small>}
                        <details>
                            <summary>Read the instructions</summary>
                            <code>{instructions}</code>
                        </details>
                    </>
                );
            case 'cloud':
                return (
                    <>
                        <p>
                            A relay passes the requests of your agent on to this wallet. The app needs a setting for
                            custom connectors.
                        </p>
                        <section>
                            <ol>
                                <li>
                                    In the settings of your agent app, add a custom connector with this address:
                                    <code>{relayAddress.replace(/\/$/, '')}/mcp</code>
                                </li>
                                <li>Connect it. The app opens a page that shows a code.</li>
                                <li>Type the code here.</li>
                            </ol>
                        </section>
                        {button(copied || 'Copy the address', async () => {
                            await navigator.clipboard.writeText(`${relayAddress.replace(/\/$/, '')}/mcp`);
                            setCopied('Copied. Copy again');
                        })}
                        <label>
                            Code
                            <input
                                value={code}
                                placeholder="ABCD-EFGH"
                                autoComplete="off"
                                spellCheck={false}
                                maxLength={12}
                                onChange={(e) => setCode(e.target.value)}
                            />
                        </label>
                        <p>
                            Only type a code from a page that you opened yourself, a moment ago. Anyone who sends you a
                            code wants to spend your money.
                        </p>
                        {button(
                            'Continue',
                            async () => {
                                const next = await askRelay({ action: 'pair', url: relayAddress, code });
                                setRelay(next);
                                setCode('');
                                if (next.asking) askLimits(next.asking.host);
                            },
                            true,
                            !code
                        )}
                        <details>
                            <summary>Use another relay</summary>
                            <label>
                                Relay address
                                <input value={relayAddress} onChange={(e) => setRelayAddress(e.target.value)} />
                            </label>
                        </details>
                        <small>
                            The relay sees each request, its amount and recipient, this account and your limits. It
                            cannot pay or change your limits. You approve each payment here, unless you allow automatic
                            payments.
                        </small>
                    </>
                );
            case 'limits':
                return (
                    <>
                        <label>
                            Name of this agent
                            <input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
                        </label>
                        <label>
                            When the agent wants to pay
                            <select
                                value={auto ? 'auto' : 'ask'}
                                onChange={(e) => chooseMode(e.target.value === 'auto')}
                            >
                                <option value="ask">Ask me every time</option>
                                <option value="auto" disabled={all.length < 2}>
                                    Pay automatically within the limits
                                </option>
                            </select>
                        </label>
                        {all.length < 2 && <small>Automatic payments need a separate account for the agent.</small>}
                        <p>What the agent may spend, for each token</p>
                        {Object.keys(limits).map((a) => {
                            const isOpen = a === asset;
                            const title = assetTitle(network.genesisHash, a);
                            return (
                                <section key={a} className="aw-token" aria-label={title}>
                                    <button
                                        type="button"
                                        className="aw-row"
                                        aria-expanded={isOpen}
                                        onClick={() => setAsset(isOpen ? '' : a)}
                                    >
                                        <strong>{title}</strong>
                                        <small>{isOpen ? 'Hide' : `${limits[a].daily || 0} a day · Change`}</small>
                                    </button>
                                    {isOpen && (
                                        <>
                                            <div className="aw-grid">
                                                {(['per', 'daily', 'total', 'count'] as const).map((field, i) => (
                                                    <Amount
                                                        key={field}
                                                        label={
                                                            [
                                                                'Per payment',
                                                                'Daily limit',
                                                                'Lifetime limit',
                                                                'Payments / day',
                                                            ][i]
                                                        }
                                                        value={limits[a][field]}
                                                        change={(v) =>
                                                            setLimits({ ...limits, [a]: { ...limits[a], [field]: v } })
                                                        }
                                                    />
                                                ))}
                                            </div>
                                            {/* A token that the agent has used keeps its books. Zero blocks it. */}
                                            {a !== 'CCD' && !grant?.rules.assets[a] && (
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        const { [a]: removed, ...rest } = limits;
                                                        setLimits(rest);
                                                        setAsset('');
                                                    }}
                                                >
                                                    Remove {title}
                                                </button>
                                            )}
                                        </>
                                    )}
                                </section>
                            );
                        })}
                        {addable.length > 0 && (
                            <label>
                                Add another token
                                <select
                                    value=""
                                    onChange={(e) => {
                                        const token = addable.find((t) => t.id === e.target.value);
                                        if (token) addTokens([token]);
                                    }}
                                >
                                    <option value="">Choose a token</option>
                                    {addable.map((t) => (
                                        <option key={t.id} value={t.id}>
                                            {assetTitle(network.genesisHash, t.id)}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        )}
                        {missingUsdc.length > 1 && (
                            <button type="button" onClick={() => addTokens(missingUsdc)}>
                                Add USDC on {missingUsdc.length === chains.length ? 'all' : 'the other'}{' '}
                                {missingUsdc.length} networks
                            </button>
                        )}
                        <small>
                            Zero blocks spending. Network fees count towards the daily and lifetime CCD limits. Daily
                            limits reset at midnight UTC.
                        </small>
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
                        {auto && anyone && (
                            <p role="alert">
                                The wallet then pays anyone the agent names, without asking you. The limits are your
                                only protection, so keep them low.
                            </p>
                        )}
                        {!anyone && (
                            <label>
                                Addresses, comma separated
                                <input value={list} onChange={(e) => setList(e.target.value)} />
                            </label>
                        )}
                        <label>
                            Access ends after
                            <select value={days} onChange={(e) => setDays(e.target.value)}>
                                <option value="1">1 day</option>
                                <option value="7">7 days</option>
                                <option value="30">30 days</option>
                                <option value="0" disabled={auto}>
                                    Until revoked
                                </option>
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
                                    <h3>{switching ? `Another account for ${name}` : `${name} wants to connect`}</h3>
                                    {remote && <p>It opens {remote.host} when you connect it.</p>}
                                    <p>
                                        {remote
                                            ? `Its requests come through ${new URL(remote.url).host}. It can ask to pay`
                                            : 'It runs on this computer. It can ask to pay'}
                                        {rules.automatic
                                            ? ', and the wallet pays within these limits.'
                                            : ', and you approve each payment here.'}
                                    </p>
                                </section>
                            )}
                            {!usable && finished.length > 1 && (
                                <label>
                                    Agent ID
                                    <select
                                        value={nextId?.key ?? ''}
                                        onChange={(e) => {
                                            const found = finished.find((i) => i.key === e.target.value);
                                            if (found) pickId(found);
                                        }}
                                    >
                                        {!nextId && <option value="">None for this account</option>}
                                        {finished.map((i) => (
                                            <option value={i.key} key={i.key}>
                                                #{i.token} · {i.name}
                                            </option>
                                        ))}
                                    </select>
                                </label>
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
                                <Row title="Payments">
                                    {rules.automatic ? 'Automatic, without asking' : 'You approve each one'}
                                </Row>
                                {usable && <Row title="Pays from">{short(grant.payer)}</Row>}
                                {info && <Row title="This account holds">{microCcd(info.accountAvailableBalance)}</Row>}
                                {agentId && <Row title="Agent ID">#{agentId.token}</Row>}
                                {Object.entries(rules.assets).map(([a, c]) => (
                                    <React.Fragment key={a}>
                                        {isUsdcAsset(a) && (
                                            <Row title="USDC on">{networkOf(network.genesisHash, a)?.name}</Row>
                                        )}
                                        <Row title="Per payment, up to">
                                            {fromUnits(c.per, c.decimals)} {assetName(a)}
                                        </Row>
                                        <Row title="Per day, up to">
                                            {fromUnits(c.daily, c.decimals)} {assetName(a)} · {c.count} payments
                                        </Row>
                                        <Row title="In total, up to">
                                            {fromUnits(c.total, c.decimals)} {assetName(a)}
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
                            {relay.asking && !usable && (
                                <p role="alert">
                                    Connect only if you started this in your own agent app a moment ago. If someone sent
                                    you the code, select Not now.
                                </p>
                            )}
                            {!usable && !remote && taken && (
                                <small>This replaces the permissions that {name} has now.</small>
                            )}
                            {rules.automatic && (
                                <>
                                    {!rules.recipients && (
                                        <p role="alert">
                                            {remote
                                                ? 'The agent, or someone who took over the relay, could send money to anyone without you, up to these limits.'
                                                : 'The agent can send money to anyone without asking you, up to these limits.'}
                                        </p>
                                    )}
                                    {remote && rules.recipients && (
                                        <p role="alert">
                                            If someone took over the relay, they could ask for payments without you. The
                                            wallet pays only the accounts above, up to these limits.
                                        </p>
                                    )}
                                    {automaticNote}
                                    {passcodeInput}
                                </>
                            )}
                            {button(
                                usable || switching ? 'Save permissions' : 'Approve connection',
                                async () => {
                                    const joining = !grant && Boolean(relay.asking);
                                    // A place of its own for each agent, so that nothing of another one is replaced.
                                    const target = joining ? newRemote(await loadAgents()) : id;
                                    const from = usable ? grant.payer : payer;
                                    if (takenBy(from))
                                        throw new Error(`${takenBy(from)?.name} already pays from this account.`);
                                    if (rules.automatic) await automatic({ action: 'verify', passcode });
                                    const { client: agent, epoch: fresh } =
                                        usable && state ? state : await send('pair', {}, target);
                                    if (paysUsdc(rules) && !seed)
                                        throw new Error('The wallet is not ready. Try again in a moment.');
                                    await send(
                                        'configure',
                                        {
                                            epoch: fresh,
                                            profile: {
                                                name: name.trim(),
                                                payer: from,
                                                network: network.genesisHash,
                                                client: agent,
                                                rules,
                                                ...(agentId ? { agentId } : {}),
                                                // Accounts of this agent alone, from the same recovery phrase.
                                                ...(paysUsdc(rules) && seed
                                                    ? usedAccounts(rules, await agentAccounts(seed, from))
                                                    : {}),
                                            },
                                        },
                                        target
                                    );
                                    if (joining)
                                        try {
                                            setRelay(
                                                await askRelay({
                                                    action: 'connect',
                                                    agent: target as string,
                                                    expires: rules.expires,
                                                })
                                            );
                                        } catch (e) {
                                            // The app got no access, so nothing stays connected.
                                            await callCompanion(target as string, 'status')
                                                .then((s) => send('revoke', { epoch: s.epoch }, target))
                                                .catch(() => undefined);
                                            setState(undefined);
                                            setRelay({});
                                            go('cloud');
                                            throw e;
                                        }
                                    setId(target);
                                    await reload();
                                    // A new agent pays from empty accounts of its own.
                                    go(!usable && !switching && paysUsdc(rules) ? 'funds' : 'home');
                                    if (rules.automatic)
                                        setSession(
                                            await automatic({ action: 'start', agent: target as string, passcode })
                                        );
                                },
                                true,
                                rules.automatic && !passcode
                            )}
                            <div className="aw-grid">
                                {jump('Change limits', 'limits')}
                                {usable || switching
                                    ? jump('Cancel', 'home')
                                    : button('Not now', async () => {
                                          if (relay.asking) await askRelay({ action: 'cancel' });
                                          close();
                                      })}
                                {!usable && !switching && !remote && copyInstructions('Copy instructions')}
                            </div>
                            {!usable &&
                                !switching &&
                                !remote &&
                                jump('My agent is in a browser tab or on a phone', 'cloud')}
                        </>
                    )
                );
            case 'funds':
                return (
                    grant && (
                        <>
                            <p>
                                {grant.name} pays from its own accounts, not from yours. Send it only what it may spend.
                            </p>
                            {needsCcd && (
                                <section>
                                    <Row title="CCD">{info ? microCcd(info.accountAvailableBalance) : '…'}</Row>
                                    {source && button('Send CCD to the agent', () => fund(source, grant.payer))}
                                </section>
                            )}
                            {payChains.map(({ asset: a }) => {
                                const title = assetTitle(network.genesisHash, a);
                                const held = heldUsdc[a];
                                const to = payerOf(grant, a);
                                return (
                                    <section key={a}>
                                        <Row title={title}>
                                            {held === undefined ? '…' : fromUnits(held.toString(), USDC_DECIMALS)}
                                        </Row>
                                        {to && button(`Receive ${title}`, () => receive(a, to))}
                                    </section>
                                );
                            })}
                            <small>
                                Fill only the networks on which the agent should pay. Taking USDC back needs a little of
                                the coin of that network for the fee, such as ETH on Base.
                            </small>
                            {jump('Done', 'home', true)}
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
                                    if (link) {
                                        // Keep the recipients that the owner named before.
                                        edit();
                                        setName(grant?.name ?? '');
                                        return;
                                    }
                                    setName(grant?.name ?? '');
                                    setTaken(true);
                                    showTerms();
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
                                <strong>{status()}</strong>
                            </div>
                            <h3>{grant.name}</h3>
                            <code>{grant.payer}</code>
                        </section>
                        {offline && <p role="alert">{offline} Trying again.</p>}
                        {link?.ended && (
                            <p role="alert">
                                The relay has ended this connection. Revoke access here, then connect your agent again.
                            </p>
                        )}
                        {active && grant.rules.automatic && !session.active && (
                            <>
                                <p>
                                    {session.ended ? `${session.ended} ` : ''}Requests wait for your approval until you
                                    turn automatic payments on.
                                </p>
                                {jump('Turn on automatic payments', 'unlock', !pending)}
                            </>
                        )}
                        {isLow && (
                            <>
                                <p>
                                    {info.accountAvailableBalance.microCcdAmount
                                        ? 'The agent’s account is almost empty. Each payment also needs CCD for the network fee.'
                                        : 'The agent’s account is empty. It pays from its own account, not from yours.'}
                                </p>
                                {payChains.length
                                    ? jump('Add funds', 'funds', !pending)
                                    : source && button('Add funds', () => fund(source, grant.payer), !pending)}
                            </>
                        )}
                        {!isLow && hasNoUsdc && (
                            <>
                                <p>The agent has no USDC yet. It pays from its own account, not from yours.</p>
                                {jump('Add funds', 'funds', !pending)}
                            </>
                        )}
                        {pending && !paysItself && button(`Review ${amountText(pending)}`, () => show(pending), true)}
                        {stuck && button('Check unsent payment', () => show(stuck))}
                        <section>
                            {info && <Row title="CCD available">{microCcd(info.accountAvailableBalance)}</Row>}
                            {chains.map(({ asset: a }) => {
                                const held = heldUsdc[a];
                                return (
                                    held !== undefined && (
                                        <Row title={assetTitle(network.genesisHash, a)} key={a}>
                                            {fromUnits(held.toString(), USDC_DECIMALS)}
                                        </Row>
                                    )
                                );
                            })}
                            {link && !link.ended && (
                                <Row title={`Through ${new URL(link.url).host}`}>
                                    {link.online ? 'Connected' : 'Connecting…'}
                                </Row>
                            )}
                            <Row title="Agent ID">
                                {grant.agentId && registry ? (
                                    <a
                                        href={explorerLink(registry, grant.agentId.token)}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                    >
                                        #{grant.agentId.token} ↗
                                    </a>
                                ) : (
                                    'None yet'
                                )}
                            </Row>
                            {Object.entries(grant.rules.assets).map(([a, c]) => (
                                <Row title={`${assetTitle(network.genesisHash, a)} today`} key={a}>
                                    {fromUnits(state?.books[a]?.today ?? '0', c.decimals)} /{' '}
                                    {fromUnits(c.daily, c.decimals)}
                                </Row>
                            ))}
                        </section>
                        {!pending && active && !grant.rules.automatic && (
                            <small>No request waiting. New ones appear here automatically.</small>
                        )}
                        {paysItself && (
                            <small>
                                {pending || latest?.status === 'submitted'
                                    ? 'Paying now…'
                                    : 'You can close this window. Payments continue while Chrome is running.'}
                            </small>
                        )}
                        <div className="aw-grid">
                            {jump('Activity', 'activity')}
                            {button('Edit limits', edit)}
                            {jump('Agent ID', 'identity')}
                            {!isLow &&
                                !hasNoUsdc &&
                                (payChains.length
                                    ? jump('Add funds', 'funds')
                                    : source && button('Add funds', () => fund(source, grant.payer)))}
                            {!remote && jump('Setup instructions', 'local')}
                            {jump('Revoke access', 'revoke')}
                            {others.length
                                ? button('All agents', () => open('list'))
                                : button('Add another agent', () => open('new'))}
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
            case 'unlock':
                return (
                    grant && (
                        <>
                            <p>
                                {grant.name} can then pay{' '}
                                {grant.rules.recipients?.map(short).join(', ') ?? 'any account'} without asking you,
                                within the limits you approved.
                            </p>
                            {automaticNote}
                            {passcodeInput}
                            {button(
                                'Turn on',
                                async () => {
                                    setSession(await automatic({ action: 'start', agent: id as string, passcode }));
                                    go('home');
                                },
                                true,
                                !passcode
                            )}
                        </>
                    )
                );
            case 'review': {
                const Approval = selected && isUsdc(selected) ? ReviewUsdc : Review;
                return (
                    selected &&
                    grant && (
                        <Approval
                            key={selected.id}
                            agent={id as string}
                            order={selected}
                            earlier={paidBefore(selected, state?.orders)}
                            unfamiliar={Boolean(remote) && !grant.rules.recipients && !known(selected, state?.orders)}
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
            }
            case 'receipt':
                return (
                    selected && (
                        <>
                            <section className="aw-hero">
                                <small>{statusOf(selected).toUpperCase()}</small>
                                <h3>{amountText(selected)}</h3>
                                <code>{selected.payTo}</code>
                            </section>
                            <section>
                                <Row title="Payer">{short(selected.payer)}</Row>
                                <Row title="Order">{short(selected.order)}</Row>
                                {selected.fee && !isUsdc(selected) && (
                                    <Row title={selected.status === 'finalized' ? 'Network fee' : 'Network fee, up to'}>
                                        <Fee value={BigInt(selected.fee)} />
                                    </Row>
                                )}
                                <small>{selected.origin}</small>
                                {isUsdcAsset(selected.asset) && selected.hash && (
                                    <UsdcExplorerLink genesisHash={selected.network} order={selected} />
                                )}
                                {selected.hash && !isUsdc(selected) && (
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
                            {selected.status === 'submitted' && isUsdc(selected) && (
                                <p>
                                    The agent has the signed payment and hands it to the service. If the service does
                                    not collect it, the amount returns to your limits. That can take half an hour after
                                    it expired.
                                </p>
                            )}
                            {selected.status === 'submitted' && !isUsdc(selected) && (
                                <p>Do not pay again. The wallet keeps checking and updates this page.</p>
                            )}
                            {selected.status === 'approved' && (
                                <>
                                    <p>The wallet closed before this payment was signed. Nothing was sent.</p>
                                    {button('Release the reserved amount', async () => {
                                        const next = await exclusive(() => release(id as string, selected));
                                        setState(next);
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
                                <Row title={statusOf(o)}>{amountText(o)}</Row>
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
                            Disconnect {grant?.name ?? 'the agent'}. It cannot ask for payments until you approve it
                            again. Spending history stays on this computer. Payments already sent cannot be recalled.
                        </p>
                        {button(
                            'Revoke connection',
                            async () => {
                                await send('revoke');
                                open(others.length ? 'list' : 'new');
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
    if (connection && !grant) fallback = 'gone';
    else if (usable) fallback = 'home';
    else if (view === 'limits') fallback = rules ? 'confirm' : 'start';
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
            {outdated && <p role="alert">{reloadHint}</p>}
            {loaded ? body() : <p role="status">Loading…</p>}
            {error && !(outdated && error === reloadHint) && <p role="alert">{error}</p>}
            {loaded && !shown && agents.length > 0 && ['start', 'identity', 'account'].includes(view) && (
                <button className="aw-return" type="button" disabled={busy} onClick={() => open('list')}>
                    {agents.length > 1 ? 'Back to your agents' : `Back to ${agents[0].grant?.name}`}
                </button>
            )}
            {loaded && !['confirm', 'account', fallback].includes(view) && (view !== 'identity' || usable) && (
                <button className="aw-return" type="button" disabled={busy} onClick={() => go(fallback)}>
                    {fallback === 'home' ? 'Return to dashboard' : 'Back'}
                </button>
            )}
        </dialog>,
        document.body
    );
}

type ListProps = Props & { agents: Connection[]; open: AgentProps['open'] };
/** Every agent with its state. Each one has its own page behind it. */
function AgentList({ agents, accounts, close, open }: ListProps) {
    const network = useAtomValue(networkConfigurationAtom);
    const [states, setStates] = useState<Record<string, { state?: LiveState; session?: AutomaticState }>>({});
    const [passcode, setPasscode] = useState('');
    const [round, setRound] = useState(0);
    const { busy, error, guarded } = useGuard(() => undefined);
    const dialog = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const node = dialog.current;
        node?.showModal();
        return () => node?.close();
    }, []);
    useEffect(() => {
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        async function look() {
            const found = await Promise.all(
                agents.map(async ({ id }) => [
                    id,
                    {
                        state:
                            isRemote(id) || hostReady()
                                ? await callCompanion(id, 'status').catch(() => undefined)
                                : undefined,
                        session: await automatic({ action: 'status', agent: id }).catch(() => undefined),
                    },
                ])
            );
            if (stopped) return;
            setStates(Object.fromEntries(found));
            timer = setTimeout(look, REFRESH_INTERVAL);
        }
        look();
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, [agents, round]);
    const isHere = ({ grant }: Connection) =>
        grant?.network === network.genesisHash && accounts.some((a) => a.address === grant.payer);
    const isActive = (grant?: LiveGrant | null) =>
        Boolean(grant && !grant.paused && (!grant.rules.expires || grant.rules.expires > Date.now()));
    const onChain = (o: LiveOrder) => `${fromUnits(o.amount, o.decimals)} ${assetTitle(network.genesisHash, o.asset)}`;
    function text(agent: Connection) {
        if (!states[agent.id]) return 'Checking…';
        const { state, session } = states[agent.id];
        if (!state?.grant) return 'No answer';
        const pending = state.orders.find((o) => o.status === 'pending');
        if (!isHere(agent)) return 'On another network';
        if (!isActive(state.grant)) return 'Paused';
        if (session?.active) return 'Pays automatically';
        if (pending) return `Asks for ${onChain(pending)}`;
        return state.grant.rules.automatic ? 'Automatic payments are off' : 'You approve each payment';
    }
    function lastPaid(agent: Connection) {
        const paid = (isHere(agent) ? states[agent.id]?.state?.orders ?? [] : []).filter(
            (o) => o.status === 'finalized'
        );
        return paid.reduce<LiveOrder | undefined>((a, b) => (a && a.created > b.created ? a : b), undefined);
    }
    const off = agents.filter((agent) => {
        const { state, session } = states[agent.id] ?? {};
        return isHere(agent) && isActive(state?.grant) && state?.grant?.rules.automatic && !session?.active;
    });
    return createPortal(
        <dialog
            className="aw"
            aria-labelledby="aw-heading"
            ref={dialog}
            onCancel={(e) => {
                e.preventDefault();
                close();
            }}
        >
            <div className="aw-top">
                <span>AGENT WALLET · {network.genesisHash === mainnet.genesisHash ? 'MAINNET' : 'TESTNET'}</span>
                <button type="button" aria-label="Close agent wallet" onClick={close}>
                    ×
                </button>
            </div>
            <h2 id="aw-heading">{views.agents}</h2>
            {agents.map((agent) => {
                const paid = lastPaid(agent);
                return (
                    <button type="button" className="aw-choice" key={agent.id} onClick={() => open(agent.id)}>
                        <strong>{agent.grant?.name}</strong>
                        <small>{text(agent)}</small>
                        {paid && <small>Last paid {onChain(paid)}</small>}
                        <small>Pays from {short(agent.grant?.payer ?? '')}</small>
                    </button>
                );
            })}
            {off.length > 0 && (
                <>
                    <label>
                        Wallet passcode
                        <input
                            type="password"
                            autoComplete="off"
                            value={passcode}
                            onChange={(e) => setPasscode(e.target.value)}
                        />
                    </label>
                    <button
                        type="button"
                        className="aw-primary"
                        disabled={busy || !passcode}
                        onClick={() =>
                            guarded(async () => {
                                // One after the other, because each one has to open the recovery phrase.
                                // eslint-disable-next-line no-await-in-loop
                                for (const { id } of off) await automatic({ action: 'start', agent: id, passcode });
                                setPasscode('');
                                setRound((n) => n + 1);
                            })
                        }
                    >
                        Turn on automatic payments for {off.map(({ grant }) => grant?.name).join(' and ')}
                    </button>
                </>
            )}
            {error && <p role="alert">{error}</p>}
            <small>Each agent has its own account, limits and history.</small>
            <button type="button" disabled={busy} onClick={() => open('new')}>
                Add another agent
            </button>
        </dialog>,
        document.body
    );
}

/** One agent opens at once. With several ones the owner chooses. */
export default function AgentPages(props: Props) {
    const { resume } = props;
    const [agents, setAgents] = useState<Connection[]>();
    const [place, setPlace] = useState({ to: '', visit: 0 });
    // A connection without permissions was never finished.
    const reload = useCallback(async () => {
        const connected = (await loadAgents()).filter(({ grant }) => grant);
        setAgents(connected);
        return connected;
    }, []);
    const open = useCallback(async (to: string) => {
        const connected = await reload();
        // A list of one agent is that agent.
        const [only, second] = connected;
        const next = to === 'list' && only && !second ? only.id : to;
        setPlace(({ visit }) => ({ to: next, visit: visit + 1 }));
    }, []);
    useEffect(() => {
        (async () => {
            const connected = await reload();
            const { asking } = await askRelay({ action: 'status' }).catch((): RelayStatus => ({}));
            if (resume || asking || !connected.length) await open('new');
            else await open('list');
        })();
    }, []);
    if (!agents || !place.to) return null;
    if (place.to === 'list') return <AgentList {...props} agents={agents} open={open} />;
    return (
        <LiveAgent
            {...props}
            key={place.visit}
            resume={resume && place.visit === 1}
            agent={place.to === 'new' ? undefined : place.to}
            agents={agents}
            reload={async () => {
                await reload();
            }}
            open={open}
        />
    );
}
