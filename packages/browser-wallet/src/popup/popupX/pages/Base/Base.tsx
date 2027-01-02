import React, { useCallback, useEffect, useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { DisplayAsQR, useAsyncMemo } from 'wallet-common-helpers';
import { addedTokensAtom, networkConfigurationAtom } from '@popup/store/settings';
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
import {
    formatTokenAmount,
    normalizeTokenAmount,
    parseTokenAmount,
    shortTokenAmount,
} from '@popup/popupX/shared/utils/helpers';
import {
    Account as UsdcAccount,
    agentIndex,
    Balance,
    addedTo,
    canBuy,
    canClaim,
    canMove,
    deriveAccount,
    chainLink,
    findHistory,
    firstAgentPayer,
    followMoves,
    followTransfers,
    getBalance,
    intentsLink,
    loadHistory,
    loadTransfers,
    LARGEST_PURCHASE,
    largestMove,
    Move,
    MOVE_FEE_PERCENT,
    Movement,
    movesOf,
    prepareClaim,
    PreparedClaim,
    PreparedMove,
    PreparedTransfer,
    prepareMove,
    prepareTransfer,
    sendClaim,
    sendMove,
    sendTransfer,
    SentTransfer,
    SMALLEST_MOVE,
    unitOf,
    USDC_DECIMALS,
    UsdcNetwork,
    usdcNetworkOf,
    usdcNetworks,
} from '@shared/usdc';
import ArrowUp from '@assets/svgX/UiKit/Arrows/arrow-up.svg';
import Transfer from '@assets/svgX/UiKit/Arrows/up-down-transfer.svg';
import Plus from '@assets/svgX/plus.svg';
import ArrowDown from '@assets/svgX/UiKit/Arrows/arrow-down.svg';
import { amountOn, isLate, networkName, paymentsOf, usdc } from './payments';

const REFRESH = 8000;
// A fee is rounded up, so that the screen never shows less than what can be taken.
const deliveryBy = ({ buys, byIntents }: PreparedMove) => {
    if (buys) return 'buyDelivery';
    return byIntents ? 'deliveryIntents' : 'delivery';
};
function coinRounded({ coinDecimals }: UsdcNetwork, amount: bigint, up = false) {
    const unit = 10n ** BigInt(coinDecimals - 9);
    return formatTokenAmount((amount + (up ? unit - 1n : 0n)) / unit, 9, 2);
}
const messageOf = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Unable to complete this step.');

const dateOf = (time: number) =>
    new Date(time).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Every Concordium account has USDC accounts of its own. An agent pays from those of its Concordium account. */
type Holder = { name: string; index: number; isAgent: boolean; account: UsdcAccount };
type ViewProps = {
    network: UsdcNetwork;
    holders: Holder[];
    selected: number;
    /** The address of the same holder on another network. */
    addressOn: (other: UsdcNetwork, index: number) => string;
    targets: UsdcNetwork[];
    /** The networks whose coin USDC can buy here, and whether it can be bought for this one from elsewhere. */
    shops: UsdcNetwork[];
    buyable: boolean;
};
function Account({ network, holders, selected, addressOn, targets, shops, buyable }: ViewProps) {
    const { t } = useTranslation('x', { keyPrefix: 'base' });
    const copy = useCopyAddress();
    // The page of an agent leads straight to the account that the owner should fill.
    const state = useLocation().state as { receive?: string } | null;
    const asked = holders.findIndex(({ account: { address } }) => address === state?.receive);
    const [holder, setHolder] = useState(asked < 0 ? selected : asked);
    const [view, setView] = useState<'overview' | 'receive' | 'send' | 'move' | 'buy' | 'claim'>(
        asked < 0 ? 'overview' : 'receive'
    );
    const [balance, setBalance] = useState<Balance>();
    const [transfers, setTransfers] = useState<SentTransfer[]>([]);
    const [found, setFound] = useState<Movement[]>([]);
    const [search, setSearch] = useState<'searching' | 'done' | 'notSearched'>('searching');
    const [to, setTo] = useState('');
    const [amount, setAmount] = useState('');
    const [prepared, setPrepared] = useState<PreparedTransfer>();
    const [moves, setMoves] = useState<Move[]>([]);
    const [target, setTarget] = useState<UsdcNetwork | undefined>(targets[0]);
    const [move, setMove] = useState<PreparedMove>();
    const [claim, setClaim] = useState<{ move: Move; prepared: PreparedClaim }>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const { account, isAgent, index, name: holderName } = holders[holder];
    // The owner fills the agents, and takes money back.
    const { symbol, decimals } = unitOf(network);
    const isToken = !!network.token;
    // An agent has no use for another token. Its owner only takes back what arrived there.
    const others = holders.filter((h, i) => i !== holder && !(h.isAgent && (isAgent || isToken)));

    const refresh = useCallback(async () => {
        const sent = await followTransfers(network, account.address);
        await followMoves();
        const moved = isToken ? [] : await movesOf(network, account.address);
        return { sent, moved, held: await getBalance(network, account.address) };
    }, [network, account.address]);
    useEffect(() => {
        let active = true;
        let timer: ReturnType<typeof setTimeout>;
        setBalance(undefined);
        loadTransfers(network, account.address).then((sent) => active && setTransfers(sent));
        if (!isToken) movesOf(network, account.address).then((moved) => active && setMoves(moved));
        const load = () =>
            refresh()
                .then(({ sent, moved, held }) => {
                    if (!active) return;
                    setTransfers(sent);
                    setMoves(moved);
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
    /** Moves to this account that Circle did not deliver in time. The owner can do it. */
    const overdue = moves.filter(
        (m) => isLate(m) && !m.deposit && m.target === network.id && m.to === account.address && canClaim(network)
    );
    /** The same for NEAR Intents. Only its own help can do something then. */
    const stuck = moves.filter((m) => !!m.deposit && m.status === 'delivering' && (isLate(m) || m.trouble));
    const payments = paymentsOf(
        t,
        network,
        account.address,
        { moves, transfers, found },
        (other) => holders.find((h) => h.account.address.toLowerCase() === other.toLowerCase())?.name
    );

    const leave = () => {
        setView('overview');
        setPrepared(undefined);
        setMove(undefined);
        setClaim(undefined);
        setError('');
    };
    const back = () => {
        setPrepared(undefined);
        setMove(undefined);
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
    const readAmount = () => {
        if (normalizeTokenAmount(amount, decimals) === undefined) throw new Error(t('invalidAmount', { decimals }));
        return parseTokenAmount(amount, decimals);
    };
    const check = () =>
        attempt(async () => {
            const wanted = readAmount();
            setPrepared(await prepareTransfer(network, account.address, to.trim(), wanted));
        });
    const [buys, moving] = [view === 'buy', view === 'move' || view === 'buy'];
    const openMove = (next: 'move' | 'buy', list: UsdcNetwork[]) => {
        setTarget(list[0]);
        setView(next);
    };
    const checkMove = (other: UsdcNetwork) =>
        attempt(async () => {
            const wanted = readAmount();
            setMove(await prepareMove(network, other, account.address, addressOn(other, index), wanted, buys));
        });
    const confirmMove = (wanted: PreparedMove) =>
        attempt(async () => {
            await sendMove(account, wanted);
            setMoves(await movesOf(network, account.address));
            setAmount('');
            leave();
        });
    const checkClaim = (late: Move) =>
        attempt(async () => {
            setClaim({ move: late, prepared: await prepareClaim(late) });
            setView('claim');
        });
    const confirmClaim = (wanted: { move: Move; prepared: PreparedClaim }) =>
        attempt(async () => {
            await sendClaim(account, wanted.move, wanted.prepared);
            setMoves(await movesOf(network, account.address));
            leave();
        });
    const confirm = (transfer: PreparedTransfer) =>
        attempt(async () => {
            await sendTransfer(network, account, transfer);
            setTransfers(await loadTransfers(network, account.address));
            setTo('');
            setAmount('');
            leave();
        });
    const largest = buys ? LARGEST_PURCHASE : target && largestMove(network, target);
    /** Who brings USDC to the chosen network. */
    const byIntents = network.kind === 'near' || target?.kind === 'near';
    const moveNote = byIntents ? 'moveNoteIntents' : 'moveNote';
    const limitNote = largest === undefined ? 'moveLeast' : 'moveMost';
    const shown = (sum: bigint) => (isToken ? `${shortTokenAmount(sum, decimals)} ${symbol}` : amountOn(network, sum));
    const problem = error && <ErrorMessage className="base-x__error">{error}</ErrorMessage>;

    return (
        <Page className="base-x">
            <Page.Top heading={t('title', { symbol, network: network.name })} />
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
                            {balance ? shown(balance.usdc) : '…'}
                        </Text.DynamicSize>
                        {balance && !network.test && !isToken && (
                            <Text.Capture>{`$${usdc(balance.usdc)}`}</Text.Capture>
                        )}
                        <Text.Capture>
                            {balance && t('coin', { amount: coinRounded(network, balance.coin), coin: network.coin })}
                        </Text.Capture>
                        {balance?.closed && <Text.Capture>{t('closed', { symbol, coin: network.coin })}</Text.Capture>}
                        {balance?.coin === 0n && buyable && (
                            <Text.Capture>{t('buyElsewhere', { coin: network.coin })}</Text.Capture>
                        )}
                        {isAgent && <Text.Capture>{t(isToken ? 'agentTokenNote' : 'agentNote')}</Text.Capture>}
                        {problem}
                        <div className="base-x__actions">
                            <Button.IconTile
                                icon={<ArrowDown />}
                                label={t('receive')}
                                onClick={() => setView('receive')}
                            />
                            <Button.IconTile icon={<ArrowUp />} label={t('send')} onClick={() => setView('send')} />
                            {targets.length > 0 && (
                                <Button.IconTile
                                    icon={<Transfer />}
                                    label={t('move')}
                                    onClick={() => openMove('move', targets)}
                                />
                            )}
                            {shops.length > 0 && (
                                <Button.IconTile
                                    icon={<Plus />}
                                    label={t('buy')}
                                    onClick={() => openMove('buy', shops)}
                                />
                            )}
                        </div>
                        {stuck.map((m) => (
                            <Card key={m.hash} className="base-x__late">
                                <Text.Main>
                                    {t(m.buys ? 'buyLate' : 'stuckTitle', {
                                        network: networkName(m.target),
                                        coin: usdcNetworkOf(m.target)?.coin,
                                    })}
                                </Text.Main>
                                <Text.Capture>
                                    {t(m.trouble ? 'stuckTrouble' : 'stuckNote', {
                                        amount: usdc(BigInt(m.amount) - BigInt(m.fee)),
                                        deposit: m.deposit,
                                    })}
                                </Text.Capture>
                                <a
                                    className="base-x__explorer"
                                    href={intentsLink(m.deposit as string)}
                                    target="_blank"
                                    rel="noreferrer"
                                >
                                    {t('stuckLink')}
                                </a>
                            </Card>
                        ))}
                        {overdue.map((m) => (
                            <Card key={m.hash} className="base-x__late">
                                <Text.Main>{t('lateTitle', { network: networkName(m.source) })}</Text.Main>
                                <Text.Capture>
                                    {t(m.claim?.status === 'sent' ? 'lateSent' : 'lateNote', {
                                        amount: usdc(m.least),
                                        coin: network.coin,
                                    })}
                                </Text.Capture>
                                {m.claim?.status !== 'sent' && (
                                    <Button.Secondary
                                        label={t('claim')}
                                        onClick={() => checkClaim(m)}
                                        disabled={busy}
                                    />
                                )}
                            </Card>
                        ))}
                        <Card>
                            <Text.Main>{t('activity')}</Text.Main>
                            {payments.map((p) => (
                                <a
                                    key={p.key}
                                    className="base-x__transfer"
                                    href={chainLink(p.network, 'tx', p.hash)}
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
                        <Text.Capture>
                            {t('onlyBase', { symbol, network: network.name, coin: network.coin })}
                        </Text.Capture>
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
                            label={t('amount', { symbol })}
                            name="amount"
                            value={amount}
                            onChange={(e) => setAmount(e.currentTarget.value)}
                        />
                        {problem}
                    </form>
                )}
                {view === 'send' && prepared && (
                    <Card className="base-x__review">
                        <Text.DynamicSize baseFontSize={32} baseTextLength={14} className="heading_big">
                            {amountOn(network, prepared.amount)}
                        </Text.DynamicSize>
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
                            <Text.Capture>
                                {t(network.kind === 'near' ? 'registers' : 'opens', { symbol })}
                            </Text.Capture>
                        )}
                        {prepared.first && <Text.Capture>{t('first')}</Text.Capture>}
                        <Text.Capture>{t('final')}</Text.Capture>
                        {problem}
                    </Card>
                )}
                {moving && !move && (
                    <form
                        id="base-move"
                        className="base-x__form"
                        onSubmit={(e) => {
                            e.preventDefault();
                            if (target) checkMove(target);
                        }}
                    >
                        <Text.Main>{t(buys ? 'buyWhere' : 'moveWhere')}</Text.Main>
                        <div className="base-x__roles" role="radiogroup">
                            {(buys ? shops : targets).map((other) => (
                                <button
                                    key={other.id}
                                    type="button"
                                    role="radio"
                                    aria-checked={other.id === target?.id}
                                    onClick={() => setTarget(other)}
                                >
                                    {buys && other.coin !== other.name ? `${other.coin} · ${other.name}` : other.name}
                                </button>
                            ))}
                        </div>
                        <Input
                            label={t('amount', { symbol })}
                            name="amount"
                            value={amount}
                            onChange={(e) => setAmount(e.currentTarget.value)}
                        />
                        <Text.Capture>
                            {t(buys ? 'buyNote' : moveNote, {
                                name: holderName,
                                percent: MOVE_FEE_PERCENT,
                                network: target?.name,
                                coin: target?.coin,
                            })}
                        </Text.Capture>
                        {target && !buys && (
                            <Text.Capture>{t('moveOn', { network: target.name, coin: target.coin })}</Text.Capture>
                        )}
                        <Text.Capture>
                            {t(buys ? 'buyMost' : limitNote, {
                                least: formatTokenAmount(SMALLEST_MOVE, USDC_DECIMALS, 0),
                                most: largest?.toString(),
                            })}
                        </Text.Capture>
                        {problem}
                    </form>
                )}
                {moving && move && (
                    <Card className="base-x__review">
                        <Text.Capture>
                            {t(move.buys ? 'buyArrives' : 'arrives', { network: move.target.name })}
                        </Text.Capture>
                        <Text.HeadingBig>
                            {move.buys
                                ? `${coinRounded(move.target, move.least)} ${move.target.coin}`
                                : `${usdc(move.least)} USDC`}
                        </Text.HeadingBig>
                        {move.worth !== undefined && (
                            <Card.RowDetails title={t('buyWorth')} value={`$${usdc(move.worth)}`} />
                        )}
                        <Card.RowDetails title={t('leaves')} value={`${usdc(move.amount)} USDC`} />
                        <Card.RowDetails
                            title={t('moveFee', { percent: move.fee ? MOVE_FEE_PERCENT : 0 })}
                            value={`${usdc(move.fee)} USDC`}
                        />
                        <Card.RowDetails title={t(deliveryBy(move))} value={`${usdc(move.delivery)} USDC`} />
                        <Card.RowDetails
                            title={t('fee')}
                            value={t('feeValue', {
                                amount: coinRounded(network, move.coinFee, true),
                                coin: network.coin,
                            })}
                        />
                        <Card.RowDetails title={t('moveTo', { name: holderName })} value={move.to} />
                        <Text.Capture>{t(move.buys ? 'buyFinal' : 'moveFinal')}</Text.Capture>
                        {move.byIntents && (
                            <Text.Capture>
                                {t(network.kind === 'evm' ? 'moveBack' : 'moveBackFee', { network: network.name })}
                            </Text.Capture>
                        )}
                        {problem}
                    </Card>
                )}
                {view === 'claim' && claim && (
                    <Card className="base-x__review">
                        <Text.Capture>{t('claimArrives', { network: network.name })}</Text.Capture>
                        <Text.HeadingBig>{`${usdc(claim.prepared.amount)} USDC`}</Text.HeadingBig>
                        <Card.RowDetails
                            title={t('fee')}
                            value={t('feeValue', {
                                amount: coinRounded(network, claim.prepared.coinFee, true),
                                coin: network.coin,
                            })}
                        />
                        <Card.RowDetails title={t('moveTo', { name: holderName })} value={claim.move.to} />
                        <Text.Capture>{t('claimNote')}</Text.Capture>
                        {problem}
                    </Card>
                )}
            </Page.Main>
            {view !== 'overview' && (
                <Page.Footer>
                    {view === 'claim' && claim && (
                        <Button.Main label={t('claimConfirm')} onClick={() => confirmClaim(claim)} disabled={busy} />
                    )}
                    {moving && !move && (
                        <Button.Main type="submit" form="base-move" label={t('check')} disabled={busy} />
                    )}
                    {moving && move && (
                        <Button.Main
                            label={t(move.buys ? 'buyConfirm' : 'moveConfirm', {
                                amount: usdc(move.amount),
                                network: move.target.name,
                                coin: move.target.coin,
                            })}
                            onClick={() => confirmMove(move)}
                            disabled={busy}
                        />
                    )}
                    {view === 'send' && !prepared && (
                        <Button.Main type="submit" form="base-send" label={t('check')} disabled={busy} />
                    )}
                    {view === 'send' && prepared && (
                        <Button.Main
                            label={t('confirm', { amount: amountOn(network, prepared.amount) })}
                            onClick={() => confirm(prepared)}
                            disabled={busy}
                        />
                    )}
                    <Button.Main
                        variant="secondary"
                        label={t(prepared || move ? 'back' : 'close')}
                        onClick={prepared || move ? back : leave}
                        disabled={busy}
                    />
                </Page.Footer>
            )}
        </Page>
    );
}

export default function Base() {
    const { t } = useTranslation('x', { keyPrefix: 'base' });
    const { chain, token } = useParams();
    const { genesisHash } = useAtomValue(networkConfigurationAtom);
    const networks = usdcNetworks(genesisHash);
    const { loading, value: added } = useAtomValue(addedTokensAtom);
    const seed = useDecryptedSeedPhrase();
    const current = useAtomValue(selectedAccountAtom);
    const network = [...(token ? addedTo(added, current ?? '', networks) : networks)].find(
        (n) => n.asset.split(':')[0] === chain && n.token?.contract === token
    );
    const id = `${network?.id}:${token}:${current}`;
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
                    return held?.usdc || (!token && held?.coin) ? [earlier] : [];
                })
            );
            list.push(...found.flat());
            return { id, list, selected: list.findIndex((h) => h.index === index) };
        },
        undefined,
        [seed, network, current, credentials]
    );
    if (network && seed && holders?.id === id)
        return (
            <Account
                key={holders.id}
                network={network}
                holders={holders.list}
                selected={holders.selected}
                addressOn={(other, index) => deriveAccount(other, seed, index).address}
                targets={token ? [] : networks.filter((other) => canMove(network, other))}
                shops={[...networks.filter((other) => other !== network), network].filter(
                    (other) => !token && canBuy(network, other)
                )}
                buyable={!token && networks.some((other) => other !== network && canBuy(other, network))}
            />
        );
    return (
        <Page className="base-x">
            <Page.Top heading={network ? unitOf(network).symbol : !token && 'USDC'} />
            <Page.Main>{!network && !loading && <Text.Capture>{t('unavailable')}</Text.Capture>}</Page.Main>
        </Page>
    );
}
