import React, { useCallback, useEffect, useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { DisplayAsQR, useAsyncMemo } from 'wallet-common-helpers';
import { networkConfigurationAtom } from '@popup/store/settings';
import { useDecryptedSeedPhrase } from '@popup/shared/utils/seed-phrase-helpers';
import Button from '@popup/popupX/shared/Button';
import Card from '@popup/popupX/shared/Card';
import ErrorMessage from '@popup/popupX/shared/Form/ErrorMessage';
import { Input } from '@popup/popupX/shared/Form/Input/Input';
import Page from '@popup/popupX/shared/Page';
import Text from '@popup/popupX/shared/Text';
import { credentialsAtom, selectedAccountAtom } from '@popup/store/account';
import { displayNameOrSplitAddress } from '@popup/shared/utils/account-helpers';
import { firstAccount, usdcIndex, usdcPayers } from '@popup/popupX/pages/AgentWallet/payers';
import { useCopyAddress } from '@popup/popupX/shared/utils/hooks';
import { formatTokenAmount, normalizeTokenAmount, parseTokenAmount } from '@popup/popupX/shared/utils/helpers';
import {
    Account as UsdcAccount,
    agentIndex,
    Balance,
    deriveAccount,
    chainLink,
    findHistory,
    firstAgentPayer,
    followTransfers,
    getBalance,
    loadHistory,
    loadTransfers,
    Movement,
    PreparedTransfer,
    prepareTransfer,
    sendTransfer,
    SentTransfer,
    USDC_DECIMALS,
    UsdcNetwork,
    usdcNetworks,
} from '@shared/usdc';
import ArrowUp from '@assets/svgX/UiKit/Arrows/arrow-up.svg';
import ArrowDown from '@assets/svgX/UiKit/Arrows/arrow-down.svg';

const REFRESH = 8000;
const usdc = (amount: bigint | string) => formatTokenAmount(BigInt(amount), USDC_DECIMALS, 2);
// A fee is rounded up, so that the screen never shows less than what can be taken.
function coinRounded({ coinDecimals }: UsdcNetwork, amount: bigint, up = false) {
    const unit = 10n ** BigInt(coinDecimals - 9);
    return formatTokenAmount((amount + (up ? unit - 1n : 0n)) / unit, 9, 2);
}
const messageOf = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Unable to complete this step.');

const short = (address: string) =>
    address.length > 20 ? `${address.slice(0, 8)}…${address.slice(-6)}` : address || '…';
const dateOf = (time: number) =>
    new Date(time).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Every Concordium account has USDC accounts of its own. An agent pays from those of its Concordium account. */
type Holder = { name: string; index: number; isAgent: boolean; account: UsdcAccount };
type ViewProps = { network: UsdcNetwork; holders: Holder[]; selected: number };
function Account({ network, holders, selected }: ViewProps) {
    const { t } = useTranslation('x', { keyPrefix: 'base' });
    const copy = useCopyAddress();
    // The page of an agent leads straight to the account that the owner should fill.
    const state = useLocation().state as { receive?: string } | null;
    const asked = holders.findIndex(({ account: { address } }) => address === state?.receive);
    const [holder, setHolder] = useState(asked < 0 ? selected : asked);
    const [view, setView] = useState<'overview' | 'receive' | 'send'>(asked < 0 ? 'overview' : 'receive');
    const [balance, setBalance] = useState<Balance>();
    const [transfers, setTransfers] = useState<SentTransfer[]>([]);
    const [found, setFound] = useState<Movement[]>([]);
    const [search, setSearch] = useState<'searching' | 'done' | 'notSearched'>('searching');
    const [to, setTo] = useState('');
    const [amount, setAmount] = useState('');
    const [prepared, setPrepared] = useState<PreparedTransfer>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const { account, isAgent, name: holderName } = holders[holder];
    // The owner fills the agents, and takes money back.
    const others = holders.filter((h, i) => i !== holder && !(isAgent && h.isAgent));

    const refresh = useCallback(async () => {
        const sent = await followTransfers(network, account.address);
        return { sent, held: await getBalance(network, account.address) };
    }, [network, account.address]);
    useEffect(() => {
        let active = true;
        let timer: ReturnType<typeof setTimeout>;
        setBalance(undefined);
        loadTransfers(network, account.address).then((sent) => active && setTransfers(sent));
        const load = () =>
            refresh()
                .then(({ sent, held }) => {
                    if (!active) return;
                    setTransfers(sent);
                    setBalance(held);
                    setError('');
                })
                .catch((e) => active && setError(messageOf(e)))
                .finally(() => {
                    if (active) timer = setTimeout(load, REFRESH);
                });
        load();
        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, [refresh]);

    const held = balance?.usdc;
    useEffect(() => {
        let active = true;
        setFound([]);
        loadHistory(network, account.address).then((list) => active && setFound(list));
        return () => {
            active = false;
        };
    }, [network, account.address]);
    // A new balance is the sign that something arrived or left.
    useEffect(() => {
        if (held === undefined) return undefined;
        let active = true;
        setSearch('searching');
        findHistory(network, account.address).then(
            (list) => {
                if (!active) return;
                setFound(list);
                setSearch('done');
            },
            () => active && setSearch('notSearched')
        );
        return () => {
            active = false;
        };
    }, [network, account.address, held]);
    const payments = [
        // What the chain confirms replaces the own record of the same payment.
        ...transfers
            .filter(({ hash }) => !found.some((f) => f.hash === hash))
            .map((sent) => ({
                key: sent.hash,
                hash: sent.hash,
                time: sent.time,
                title: t(`status.${sent.status}`),
                other: t('toShort', { address: short(sent.to) }),
                amount: `−${usdc(sent.amount)} USDC`,
            })),
        ...found.map(({ id, hash, time, out, other, amount: moved }) => ({
            key: id,
            hash,
            time,
            title: t(out ? 'status.done' : 'received'),
            other: t(out ? 'toShort' : 'from', {
                address:
                    holders.find((h) => h.account.address.toLowerCase() === other.toLowerCase())?.name ?? short(other),
            }),
            amount: `${out ? '−' : '+'}${usdc(moved)} USDC`,
        })),
    ].sort((a, b) => b.time - a.time);

    const leave = () => {
        setView('overview');
        setPrepared(undefined);
        setError('');
    };
    const choose = (next: number) => {
        leave();
        setHolder(next);
        setTo('');
        setAmount('');
    };
    const attempt = async (task: () => Promise<void>) => {
        setBusy(true);
        setError('');
        await task().catch((e) => setError(messageOf(e)));
        setBusy(false);
    };
    const check = () =>
        attempt(async () => {
            if (normalizeTokenAmount(amount, USDC_DECIMALS) === undefined) throw new Error(t('invalidAmount'));
            setPrepared(
                await prepareTransfer(network, account.address, to.trim(), parseTokenAmount(amount, USDC_DECIMALS))
            );
        });
    const confirm = (transfer: PreparedTransfer) =>
        attempt(async () => {
            await sendTransfer(network, account, transfer);
            setTransfers(await loadTransfers(network, account.address));
            setTo('');
            setAmount('');
            leave();
        });
    const problem = error && <ErrorMessage className="base-x__error">{error}</ErrorMessage>;

    return (
        <Page className="base-x">
            <Page.Top heading={t('title', { network: network.name })} />
            <Page.Main>
                <div className="base-x__roles" role="tablist">
                    {holders.map(({ name, account: { address } }, i) => (
                        <button
                            key={address}
                            type="button"
                            role="tab"
                            aria-selected={i === holder}
                            onClick={() => choose(i)}
                        >
                            {name}
                        </button>
                    ))}
                </div>
                <Text.Capture className="base-x__test">
                    {t(network.test ? 'test' : 'real', { network: network.name })}
                </Text.Capture>
                {view === 'overview' && (
                    <>
                        <Text.DynamicSize baseFontSize={32} baseTextLength={14} className="heading_big">
                            {balance ? `${usdc(balance.usdc)} USDC` : '…'}
                        </Text.DynamicSize>
                        <Text.Capture>
                            {balance && t('coin', { amount: coinRounded(network, balance.coin), coin: network.coin })}
                        </Text.Capture>
                        {balance?.closed && <Text.Capture>{t('closed', { coin: network.coin })}</Text.Capture>}
                        {isAgent && <Text.Capture>{t('agentNote')}</Text.Capture>}
                        {problem}
                        <div className="base-x__actions">
                            <Button.IconTile
                                icon={<ArrowDown />}
                                label={t('receive')}
                                onClick={() => setView('receive')}
                            />
                            <Button.IconTile icon={<ArrowUp />} label={t('send')} onClick={() => setView('send')} />
                        </div>
                        <Card>
                            <Text.Main>{t('activity')}</Text.Main>
                            {payments.map((p) => (
                                <a
                                    key={p.key}
                                    className="base-x__transfer"
                                    href={chainLink(network, 'tx', p.hash)}
                                    target="_blank"
                                    rel="noreferrer"
                                >
                                    <span>
                                        <Text.Main>{p.title}</Text.Main>
                                        <Text.Capture>{p.other}</Text.Capture>
                                        <Text.Capture>{dateOf(p.time)}</Text.Capture>
                                    </span>
                                    <Text.Label>{p.amount}</Text.Label>
                                </a>
                            ))}
                            {search !== 'done' && <Text.Capture>{t(search)}</Text.Capture>}
                            {search === 'done' && !payments.length && <Text.Capture>{t('empty')}</Text.Capture>}
                            <a
                                className="base-x__explorer"
                                href={chainLink(network, 'address', account.address)}
                                target="_blank"
                                rel="noreferrer"
                            >
                                {t('explorer')}
                            </a>
                        </Card>
                    </>
                )}
                {view === 'receive' && (
                    <Card type="gradient" className="base-x__receive">
                        <DisplayAsQR value={account.address} bgColor="transparent" className="qr-card" />
                        <Text.Main>{account.address}</Text.Main>
                        <Text.Capture>{t('onlyBase', { network: network.name })}</Text.Capture>
                        <Text.Capture>{t('linked', { name: holderName })}</Text.Capture>
                        <Button.Secondary label={t('copy')} onClick={() => copy(account.address)} />
                    </Card>
                )}
                {view === 'send' && !prepared && (
                    <form
                        id="base-send"
                        className="base-x__form"
                        onSubmit={(e) => {
                            e.preventDefault();
                            check();
                        }}
                    >
                        <Input label={t('to')} name="to" value={to} onChange={(e) => setTo(e.currentTarget.value)} />
                        {others.map(({ name, account: { address } }) => (
                            <Button.Secondary
                                key={address}
                                label={t('toAgent', { name })}
                                onClick={() => setTo(address)}
                            />
                        ))}
                        <Input
                            label={t('amount')}
                            name="amount"
                            value={amount}
                            onChange={(e) => setAmount(e.currentTarget.value)}
                        />
                        {problem}
                    </form>
                )}
                {view === 'send' && prepared && (
                    <Card className="base-x__review">
                        <Text.HeadingBig>{`${usdc(prepared.amount)} USDC`}</Text.HeadingBig>
                        <Card.RowDetails title={t('recipient')} value={prepared.to} />
                        <Card.RowDetails title={t('network')} value={network.name} />
                        <Card.RowDetails
                            title={t('fee')}
                            value={t('feeValue', {
                                amount: coinRounded(network, prepared.fee, true),
                                coin: network.coin,
                            })}
                        />
                        {prepared.opens && (
                            <Text.Capture>{t(network.kind === 'near' ? 'registers' : 'opens')}</Text.Capture>
                        )}
                        {prepared.first && <Text.Capture>{t('first')}</Text.Capture>}
                        <Text.Capture>{t('final')}</Text.Capture>
                        {problem}
                    </Card>
                )}
            </Page.Main>
            {view !== 'overview' && (
                <Page.Footer>
                    {view === 'send' && !prepared && (
                        <Button.Main type="submit" form="base-send" label={t('check')} disabled={busy} />
                    )}
                    {view === 'send' && prepared && (
                        <Button.Main
                            label={t('confirm', { amount: usdc(prepared.amount) })}
                            onClick={() => confirm(prepared)}
                            disabled={busy}
                        />
                    )}
                    <Button.Main
                        variant="secondary"
                        label={t(prepared ? 'back' : 'close')}
                        onClick={prepared ? () => setPrepared(undefined) : leave}
                        disabled={busy}
                    />
                </Page.Footer>
            )}
        </Page>
    );
}

export default function Base() {
    const { t } = useTranslation('x', { keyPrefix: 'base' });
    const { chain } = useParams();
    const { genesisHash } = useAtomValue(networkConfigurationAtom);
    const networks = usdcNetworks(genesisHash);
    const network = networks.find(({ asset }) => asset.split(':')[0] === chain);
    const seed = useDecryptedSeedPhrase();
    const current = useAtomValue(selectedAccountAtom);
    const credentials = useAtomValue(credentialsAtom);
    const holders = useAsyncMemo(
        async () => {
            if (!seed || !network) return undefined;
            const holder = (name: string, index: number, isAgent = false): Holder => ({
                name,
                index,
                isAgent,
                account: deriveAccount(network, seed, index),
            });
            const named = (address?: string) =>
                credentials.find((c) => c.address === address && c.credName)?.credName ?? t('owner');
            const first = firstAccount(credentials);
            const list = [holder(named(first), 0)];
            const agents = await usdcPayers(genesisHash);
            const indexes = await Promise.all(agents.map(({ payer }) => agentIndex(payer)));
            agents.forEach(({ name }, i) => list.push(holder(name, indexes[i], true)));
            const index = current ? await usdcIndex(current, genesisHash, credentials) : 0;
            if (!list.some((h) => h.index === index))
                list.unshift(holder(displayNameOrSplitAddress(credentials.find((c) => c.address === current)), index));
            // A restored wallet does not know its agents any more, but their money may still be there.
            const forgotten = [
                ...((await firstAgentPayer()) ? [] : [1]),
                ...(first ? [await agentIndex(first)] : []),
            ].filter((i) => !list.some((h) => h.index === i));
            const found = await Promise.all(
                forgotten.map(async (i) => {
                    const earlier = holder(t('earlier'), i, true);
                    const held = await getBalance(network, earlier.account.address).catch(() => undefined);
                    return held?.usdc || held?.coin ? [earlier] : [];
                })
            );
            list.push(...found.flat());
            return { id: `${network.id}:${current}`, list, selected: list.findIndex((h) => h.index === index) };
        },
        undefined,
        [seed, network, current, credentials]
    );
    if (network && holders?.id === `${network.id}:${current}`)
        return <Account key={holders.id} network={network} holders={holders.list} selected={holders.selected} />;
    return (
        <Page className="base-x">
            <Page.Top heading="USDC" />
            <Page.Main>{!network && <Text.Capture>{t('unavailable')}</Text.Capture>}</Page.Main>
        </Page>
    );
}
