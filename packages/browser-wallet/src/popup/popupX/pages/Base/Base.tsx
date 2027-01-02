import React, { useCallback, useEffect, useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { useAtom, useAtomValue } from 'jotai';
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
    isAdded,
    isStable,
    LARGEST_BY_INTENTS,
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
    Token,
    SMALLEST_MOVE,
    swapOf,
    unitOf,
    USDC_DECIMALS,
    UsdcNetwork,
    usdcNetworkOf,
    usdcNetworks,
} from '@shared/usdc';
import ArrowUp from '@assets/svgX/UiKit/Arrows/arrow-up.svg';
import Exchange from '@assets/svgX/arrows-clockwise.svg';
import Transfer from '@assets/svgX/UiKit/Arrows/up-down-transfer.svg';
import Plus from '@assets/svgX/plus.svg';
import ArrowDown from '@assets/svgX/UiKit/Arrows/arrow-down.svg';
import { amountOn, isLate, networkName, paymentsOf, soldBy, usdc } from './payments';

const REFRESH = 8000;
// A fee is rounded up, so that the screen never shows less than what can be taken.
const deliveryBy = ({ buys, swaps, byIntents }: PreparedMove) => {
    if (swaps) return 'swapDelivery';
    if (buys) return 'buyDelivery';
    return byIntents ? 'deliveryIntents' : 'delivery';
};
function coinRounded({ coinDecimals }: UsdcNetwork, amount: bigint, up = false) {
    const unit = 10n ** BigInt(coinDecimals - 9);
    return formatTokenAmount((amount + (up ? unit - 1n : 0n)) / unit, 9, 2);
}
/** What one of the token costs in USDC, or brings, with every fee and the least that arrives. */
function worstRate({ source, target, amount, least }: PreparedMove) {
    const [token, tokens, paid] = source.token ? [source.token, amount, least] : [target.token, least, amount];
    return token && tokens ? (paid * 10n ** BigInt(token.decimals)) / tokens : 0n;
}
const messageOf = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Unable to complete this step.');

const dateOf = (time: number) =>
    new Date(time).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

const confirmText = ({ buys, swaps }: PreparedMove) => {
    if (swaps) return 'swapConfirm';
    return buys ? 'buyConfirm' : 'moveConfirm';
};
const lateTitle = (m: Move) => {
    if (m.sells || m.gets) return 'swapLate';
    return m.buys ? 'buyLate' : 'stuckTitle';
};
const symbolsOf = (from?: Token, to?: Token) => ({ from: from?.symbol ?? 'USDC', to: to?.symbol ?? 'USDC' });

/** Every Concordium account has USDC accounts of its own. An agent pays from those of its Concordium account. */
type Holder = { name: string; index: number; isAgent: boolean; account: UsdcAccount; owner?: string };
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
    const [view, setView] = useState<'overview' | 'receive' | 'send' | 'move' | 'buy' | 'swap' | 'claim'>(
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
    const { account, isAgent, index, name: holderName, owner } = holders[holder];
    const [{ loading, value: added }, setAdded] = useAtom(addedTokensAtom);
    // The owner fills the agents, and takes money back.
    const { symbol, decimals } = unitOf(network);
    const isToken = !!network.token;
    // An agent has no use for another token. Its owner only takes back what arrived there.
    // An agent does not get other tokens, but they can be turned into USDC.
    const swapped = swapOf(network);
    const swapTarget = swapped?.token && (isAgent || !owner || loading) ? undefined : swapped;
    const others = holders.filter((h, i) => i !== holder && !(h.isAgent && (isAgent || isToken)));

    const refresh = useCallback(async () => {
        const sent = await followTransfers(network, account.address);
        await followMoves();
        const moved = await movesOf(network, account.address);
        return { sent, moved, held: await getBalance(network, account.address) };
    }, [network, account.address]);
    useEffect(() => {
        let active = true;
        let timer: ReturnType<typeof setTimeout>;
        setBalance(undefined);
        loadTransfers(network, account.address).then((sent) => active && setTransfers(sent));
        movesOf(network, account.address).then((moved) => active && setMoves(moved));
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
    const [buys, swaps] = [view === 'buy', view === 'swap'];
    const moving = view === 'move' || buys || swaps;
    const openMove = (next: 'move' | 'buy' | 'swap', list: UsdcNetwork[]) => {
        setTarget(list[0]);
        setView(next);
    };
    const checkMove = (next: UsdcNetwork) =>
        attempt(async () => {
            const wanted = readAmount();
            setMove(await prepareMove(network, next, account.address, addressOn(next, index), wanted, buys));
        });
    const confirmMove = (wanted: PreparedMove) =>
        attempt(async () => {
            await sendMove(account, wanted);
            const { token, id } = wanted.target;
            // The owner should see what arrives. If this fails, the swap still went out, and the token can be added by hand.
            if (token && owner && !isAdded(added, owner, network, token.contract))
                await Promise.resolve(setAdded([...added, { ...token, network: id, account: owner }])).catch(
                    () => undefined
                );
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
    const mostMoved = target && largestMove(network, target);
    const largest = { buy: LARGEST_PURCHASE, swap: LARGEST_BY_INTENTS }[view as string] ?? mostMoved;
    /** Who brings USDC to the chosen network. */
    const byIntents = network.kind === 'near' || target?.kind === 'near';
    const moveNote = byIntents ? 'moveNoteIntents' : 'moveNote';
    const pair = symbolsOf(network.token, target?.token);
    const words = () => {
        if (swaps) return ['swapWhere', 'swapNote', isStable(network) ? 'swapMost' : 'swapMostWorth'] as const;
        if (buys) return ['buyWhere', 'buyNote', 'buyMost'] as const;
        return ['moveWhere', moveNote, largest === undefined ? 'moveLeast' : 'moveMost'] as const;
    };
    const [whereText, noteText, limitText] = words();
    const ownToken = swapTarget ? 'swapAgent' : 'agentTokenNote';
    const agentNote = isToken ? ownToken : 'agentNote';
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
                        {isAgent && <Text.Capture>{t(agentNote)}</Text.Capture>}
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
                            {swapTarget && (
                                <Button.IconTile
                                    icon={<Exchange />}
                                    label={t('swap')}
                                    onClick={() => openMove('swap', [swapTarget])}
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
                                    {t(lateTitle(m), {
                                        network: networkName(m.target),
                                        coin: usdcNetworkOf(m.target)?.coin,
                                        ...symbolsOf(m.sells, m.gets),
                                    })}
                                </Text.Main>
                                <Text.Capture>
                                    {t(m.trouble ? 'stuckTrouble' : 'stuckNote', {
                                        amount: soldBy(m, BigInt(m.amount) - BigInt(m.fee)),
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
                        <Text.Main>{t(whereText, pair)}</Text.Main>
                        {!swaps && (
                            <div className="base-x__roles" role="radiogroup">
                                {(buys ? shops : targets).map((n) => (
                                    <button
                                        key={n.id}
                                        type="button"
                                        role="radio"
                                        aria-checked={n.id === target?.id}
                                        onClick={() => setTarget(n)}
                                    >
                                        {buys && n.coin !== n.name ? `${n.coin} · ${n.name}` : n.name}
                                    </button>
                                ))}
                            </div>
                        )}
                        <Input
                            label={t('amount', { symbol })}
                            name="amount"
                            value={amount}
                            onChange={(e) => setAmount(e.currentTarget.value)}
                        />
                        <Text.Capture>
                            {t(noteText, {
                                ...pair,
                                name: holderName,
                                percent: MOVE_FEE_PERCENT,
                                network: target?.name,
                                coin: target?.coin,
                            })}
                        </Text.Capture>
                        {target && !buys && !swaps && (
                            <Text.Capture>{t('moveOn', { network: target.name, coin: target.coin })}</Text.Capture>
                        )}
                        <Text.Capture>
                            {t(limitText, {
                                symbol,
                                least: formatTokenAmount(SMALLEST_MOVE, USDC_DECIMALS, 0),
                                most: largest?.toString(),
                            })}
                        </Text.Capture>
                        {target?.token && owner && !isAdded(added, owner, network, target.token.contract) && (
                            <Text.Capture>{t('swapAdds', pair)}</Text.Capture>
                        )}
                        {problem}
                    </form>
                )}
                {moving && move && (
                    <Card className="base-x__review">
                        <Text.Capture>
                            {t(move.buys ? 'buyArrives' : 'arrives', { network: move.target.name })}
                        </Text.Capture>
                        <Text.DynamicSize baseFontSize={32} baseTextLength={14} className="heading_big">
                            {move.buys
                                ? `${coinRounded(move.target, move.least)} ${move.target.coin}`
                                : amountOn(move.target, move.least)}
                        </Text.DynamicSize>
                        {move.swaps && !(isStable(move.source) && isStable(move.target)) && (
                            <Card.RowDetails
                                title={t('swapRate')}
                                value={t('swapRateValue', {
                                    symbol: (move.source.token ?? move.target.token)?.symbol,
                                    amount: formatTokenAmount(worstRate(move) / 10000n, 2, 2),
                                })}
                            />
                        )}
                        {move.worth !== undefined && (
                            <Card.RowDetails title={t('buyWorth')} value={`$${usdc(move.worth)}`} />
                        )}
                        <Card.RowDetails title={t('leaves')} value={amountOn(network, move.amount)} />
                        <Card.RowDetails
                            title={t('moveFee', { percent: move.fee ? MOVE_FEE_PERCENT : 0 })}
                            value={amountOn(network, move.fee)}
                        />
                        <Card.RowDetails title={t(deliveryBy(move))} value={`${usdc(move.delivery)} USDC`} />
                        <Card.RowDetails
                            title={t('fee')}
                            value={t('feeValue', {
                                amount: coinRounded(network, move.coinFee, true),
                                coin: network.coin,
                            })}
                        />
                        <Card.RowDetails
                            title={t(move.swaps ? 'swapTo' : 'moveTo', { name: holderName })}
                            value={move.to}
                        />
                        <Text.Capture>{t(move.buys || move.swaps ? 'buyFinal' : 'moveFinal')}</Text.Capture>
                        {move.byIntents && (
                            <Text.Capture>
                                {t(network.kind === 'evm' || !move.fee ? 'moveBack' : 'moveBackFee', {
                                    network: network.name,
                                    symbol,
                                })}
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
                            label={t(confirmText(move), {
                                amount: move.swaps ? amountOn(network, move.amount) : usdc(move.amount),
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
            const holder = (name: string, index: number, isAgent = false, owner?: string): Holder => ({
                name,
                index,
                isAgent,
                owner,
                account: deriveAccount(network, seed, index),
            });
            const named = (address?: string) =>
                credentials.find((c) => c.address === address && c.credName)?.credName ?? t('owner');
            const first = firstAccount(credentials);
            const list = [holder(named(first), 0, false, first)];
            const agents = await usdcPayers(genesisHash);
            const indexes = await Promise.all(agents.map(({ payer }) => agentIndex(payer)));
            agents.forEach(({ name }, i) => list.push(holder(name, indexes[i], true)));
            const index = current ? await usdcIndex(current, genesisHash, credentials) : 0;
            if (!list.some((h) => h.index === index))
                list.unshift(
                    holder(
                        displayNameOrSplitAddress(credentials.find((c) => c.address === current)),
                        index,
                        false,
                        current
                    )
                );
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
