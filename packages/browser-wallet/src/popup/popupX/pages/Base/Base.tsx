import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { DisplayAsQR } from 'wallet-common-helpers';
import { networkConfigurationAtom } from '@popup/store/settings';
import { useDecryptedSeedPhrase } from '@popup/shared/utils/seed-phrase-helpers';
import Button from '@popup/popupX/shared/Button';
import Card from '@popup/popupX/shared/Card';
import ErrorMessage from '@popup/popupX/shared/Form/ErrorMessage';
import { Input } from '@popup/popupX/shared/Form/Input/Input';
import Page from '@popup/popupX/shared/Page';
import Text from '@popup/popupX/shared/Text';
import { useCopyAddress } from '@popup/popupX/shared/utils/hooks';
import { formatTokenAmount, normalizeTokenAmount, parseTokenAmount } from '@popup/popupX/shared/utils/helpers';
import {
    Account as UsdcAccount,
    Balance,
    deriveAccount,
    chainLink,
    followTransfers,
    getBalance,
    loadTransfers,
    PreparedTransfer,
    prepareTransfer,
    Role,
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

type ViewProps = { network: UsdcNetwork; accounts: Record<Role, UsdcAccount> };
function Account({ network, accounts }: ViewProps) {
    const { t } = useTranslation('x', { keyPrefix: 'base' });
    const copy = useCopyAddress();
    const [role, setRole] = useState<Role>('owner');
    const [view, setView] = useState<'overview' | 'receive' | 'send'>('overview');
    const [balance, setBalance] = useState<Balance>();
    const [transfers, setTransfers] = useState<SentTransfer[]>([]);
    const [to, setTo] = useState('');
    const [amount, setAmount] = useState('');
    const [prepared, setPrepared] = useState<PreparedTransfer>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const account = accounts[role];
    const other = accounts[role === 'owner' ? 'agent' : 'owner'];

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

    const leave = () => {
        setView('overview');
        setPrepared(undefined);
        setError('');
    };
    const choose = (next: Role) => {
        leave();
        setRole(next);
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
                    {(['owner', 'agent'] as const).map((r) => (
                        <button key={r} type="button" role="tab" aria-selected={r === role} onClick={() => choose(r)}>
                            {t(r)}
                        </button>
                    ))}
                </div>
                <Text.Capture className="base-x__test">{t('test', { network: network.name })}</Text.Capture>
                {view === 'overview' && (
                    <>
                        <Text.DynamicSize baseFontSize={32} baseTextLength={14} className="heading_big">
                            {balance ? `${usdc(balance.usdc)} USDC` : '…'}
                        </Text.DynamicSize>
                        <Text.Capture>
                            {balance && t('coin', { amount: coinRounded(network, balance.coin), coin: network.coin })}
                        </Text.Capture>
                        {role === 'agent' && <Text.Capture>{t('agentNote')}</Text.Capture>}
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
                            {!transfers.length && <Text.Capture>{t('empty')}</Text.Capture>}
                            {transfers.map((sent) => (
                                <a
                                    key={sent.hash}
                                    className="base-x__transfer"
                                    href={chainLink(network, 'tx', sent.hash)}
                                    target="_blank"
                                    rel="noreferrer"
                                >
                                    <span>
                                        <Text.Capture>{t(`status.${sent.status}`)}</Text.Capture>
                                        <Text.Capture>{`${sent.to.slice(0, 8)}…${sent.to.slice(-6)}`}</Text.Capture>
                                    </span>
                                    <Text.Label>{`${usdc(sent.amount)} USDC`}</Text.Label>
                                </a>
                            ))}
                        </Card>
                    </>
                )}
                {view === 'receive' && (
                    <Card type="gradient" className="base-x__receive">
                        <DisplayAsQR value={account.address} bgColor="transparent" className="qr-card" />
                        <Text.Main>{account.address}</Text.Main>
                        <Text.Capture>{t('onlyBase', { network: network.name })}</Text.Capture>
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
                        <Button.Secondary
                            label={t(role === 'owner' ? 'toAgent' : 'toOwner')}
                            onClick={() => setTo(other.address)}
                        />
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
                        {prepared.opens && <Text.Capture>{t('opens')}</Text.Capture>}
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
    const networks = usdcNetworks(useAtomValue(networkConfigurationAtom).genesisHash);
    const network = networks.find(({ asset }) => asset.split(':')[0] === chain);
    const seed = useDecryptedSeedPhrase();
    const accounts = useMemo(
        () =>
            seed && network
                ? { owner: deriveAccount(network, seed, 'owner'), agent: deriveAccount(network, seed, 'agent') }
                : undefined,
        [seed, network]
    );
    if (network && accounts) return <Account key={network.id} network={network} accounts={accounts} />;
    return (
        <Page className="base-x">
            <Page.Top heading="USDC" />
            <Page.Main>{!network && <Text.Capture>{t('unavailable')}</Text.Capture>}</Page.Main>
        </Page>
    );
}
