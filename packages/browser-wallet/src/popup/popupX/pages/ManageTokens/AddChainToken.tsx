import React, { ReactNode, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAtom } from 'jotai';
import { absoluteRoutes } from '@popup/popupX/constants/routes';
import Button from '@popup/popupX/shared/Button';
import Card from '@popup/popupX/shared/Card';
import ErrorMessage from '@popup/popupX/shared/Form/ErrorMessage';
import { Input } from '@popup/popupX/shared/Form/Input/Input';
import Page from '@popup/popupX/shared/Page';
import Text from '@popup/popupX/shared/Text';
import TokenLetter from '@popup/popupX/shared/TokenLetter';
import TokenList from '@popup/popupX/shared/TokenList';
import { useGenericToast } from '@popup/popupX/shared/utils/hooks';
import { addedTokensAtom } from '@popup/store/settings';
import { chainLink, isAdded, isKnown, knownTokens, readToken, Token, UsdcNetwork } from '@shared/usdc';
import useTokenWrite from './useTokenWrite';

type Props = { account: string; network: UsdcNetwork; children: ReactNode };
/** Add a token next to USDC on one network, from the short list of this wallet or by its address. */
export default function AddChainToken({ account, network, children }: Props) {
    const { t } = useTranslation('x', { keyPrefix: 'mangeTokens' });
    const nav = useNavigate();
    const toast = useGenericToast();
    const write = useTokenWrite(account, () => toast(t('saveError')));
    const [{ loading, value: added }, setAdded] = useAtom(addedTokensAtom);
    const [address, setAddress] = useState('');
    const [found, setFound] = useState<Token>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const has = ({ contract }: Token) => isAdded(added, account, network, contract);
    const known = knownTokens(network);

    const find = async () => {
        setBusy(true);
        setError('');
        await readToken(network, address).then(setFound, (e) => setError(e instanceof Error ? e.message : ''));
        setBusy(false);
    };
    const add = (token: Token) =>
        !loading &&
        !has(token) &&
        write(
            token.contract,
            () => setAdded([...added, { ...token, network: network.id, account }]),
            // The list shows the new token.
            () => nav(absoluteRoutes.home.manageTokenList.path)
        );

    return (
        <Page className="add-token-x chain-token">
            <Page.Top heading={t('addToken')} />
            <Page.Main>
                {!found && (
                    <>
                        {children}
                        {!loading && known.length > 0 && (
                            <>
                                <Text.Main>{t('known')}</Text.Main>
                                <TokenList>
                                    {known.map((token) => (
                                        <TokenList.ItemHide
                                            key={token.contract}
                                            thumbnail={<TokenLetter symbol={token.symbol} />}
                                            symbol={token.symbol}
                                            notes={token.name === token.symbol ? [] : [token.name]}
                                            action={t(has(token) ? 'inList' : 'add')}
                                            onClick={() => add(token)}
                                        />
                                    ))}
                                </TokenList>
                                <Text.Main>{t('otherToken')}</Text.Main>
                            </>
                        )}
                        <Text.Capture>{t(`addressHint.${network.kind}`, { network: network.name })}</Text.Capture>
                        <form
                            id="find-token"
                            onSubmit={(e) => {
                                e.preventDefault();
                                find();
                            }}
                        >
                            <Input
                                label={t('tokenAddress')}
                                name="tokenAddress"
                                value={address}
                                onChange={(e) => setAddress(e.currentTarget.value)}
                            />
                        </form>
                        {error && <ErrorMessage>{error}</ErrorMessage>}
                    </>
                )}
                {found && (
                    <Card className="chain-token__found">
                        <Text.HeadingBig>{found.symbol}</Text.HeadingBig>
                        <Text.Main>{t('foundOn', { name: found.name, network: network.name })}</Text.Main>
                        <Card.RowDetails title={t('tokenAddress')} value={found.contract} />
                        {!isKnown(network, found.contract) && (
                            <Text.Capture className="chain-token__warning">{t('unknown')}</Text.Capture>
                        )}
                        <a href={chainLink(network, 'address', found.contract)} target="_blank" rel="noreferrer">
                            {t('onExplorer')}
                        </a>
                        <Text.Capture>{t('ownerOnly')}</Text.Capture>
                    </Card>
                )}
            </Page.Main>
            <Page.Footer>
                {found ? (
                    <>
                        <Button.Main
                            label={t(has(found) ? 'inList' : 'add')}
                            disabled={has(found)}
                            onClick={() => add(found)}
                        />
                        <Button.Main variant="secondary" label={t('back')} onClick={() => setFound(undefined)} />
                    </>
                ) : (
                    <Button.Main type="submit" form="find-token" label={t('find')} disabled={busy || !address.trim()} />
                )}
            </Page.Footer>
        </Page>
    );
}
