import React from 'react';
import Page from '@popup/popupX/shared/Page';
import Plus from '@assets/svgX/plus.svg';
import Button from '@popup/popupX/shared/Button';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { relativeRoutes } from '@popup/popupX/constants/routes';
import { WalletCredential } from '@shared/storage/types';
import { useFlattenedAccountTokens } from '@popup/pages/Account/Tokens/utils';
import { getMetadataUnique } from '@shared/utils/token-helpers';
import { withSelectedCredential } from '@popup/popupX/shared/utils/hoc';
import Text from '@popup/popupX/shared/Text';
import TokenList from '@popup/popupX/shared/TokenList';
import { useAtom } from 'jotai';
import { useUpdateAtom } from 'jotai/utils';
import { formatTokenAmount } from '@popup/popupX/shared/utils/helpers';
import { hiddenUsdcAtom } from '@popup/store/settings';
import { USDC_DECIMALS, UsdcNetwork } from '@shared/usdc';
import Usdc from '@assets/svgX/usdc.svg';
import { removeTokenFromCurrentAccountAtom } from '@popup/store/token';
import { useGenericToast } from '@popup/popupX/shared/utils/hooks';
import { useUsdcAccount, useUsdcBalance } from '../MainPage/useUsdc';
import useTokenWrite from './useTokenWrite';

/** Hook loading every fungible token added to the account. */
function useAccountFungibleTokens(account: WalletCredential) {
    const tokens = useFlattenedAccountTokens(account);
    return tokens.filter((t) => !getMetadataUnique(t.metadata));
}

type UsdcRowProps = { network: UsdcNetwork; seed?: string; index?: number; hidden: boolean; onToggle: () => void };
/** USDC on one network. Hiding it only takes it off the overview. */
function UsdcRow({ network, seed, index, hidden, onToggle }: UsdcRowProps) {
    const { t } = useTranslation('x', { keyPrefix: 'mangeTokens' });
    const { held } = useUsdcBalance(network, seed, index);
    const balance = held && t('usdcBalance', { amount: formatTokenAmount(held.usdc, USDC_DECIMALS, 2, 2) });
    return (
        <TokenList.ItemHide
            thumbnail={<Usdc />}
            symbol="USDC"
            notes={[network.name, balance ?? '…']}
            action={hidden ? t('show') : t('hide')}
            onClick={onToggle}
        />
    );
}

function ManageTokenList({ credential }: { credential: WalletCredential }) {
    const { t } = useTranslation('x', { keyPrefix: 'mangeTokens' });
    const remove = useUpdateAtom(removeTokenFromCurrentAccountAtom);
    const nav = useNavigate();
    const toast = useGenericToast();
    const write = useTokenWrite(credential.address, () => toast(t('saveError')));
    const navToAddToken = () => nav(relativeRoutes.home.manageTokenList.addToken.path);
    const tokens = useAccountFungibleTokens(credential);
    const { networks, hidden, seed, index } = useUsdcAccount(credential);
    const [, setHidden] = useAtom(hiddenUsdcAtom);
    const toggle = (id: string) =>
        setHidden(hidden.includes(id) ? hidden.filter((other) => other !== id) : [...hidden, id]);

    const removeToken = (contractIndex: string, id: string, name?: string) => {
        return write(
            JSON.stringify([contractIndex, id]),
            () => remove({ contractIndex, tokenId: id }),
            () => toast(t('removed'), name)
        );
    };

    return (
        <Page className="manage-token-list-x">
            <Page.Top heading={t('manageTokenList')}>
                <Button.Icon icon={<Plus />} onClick={navToAddToken} />
            </Page.Top>
            <Page.Main>
                <Text.Capture>{t('usdcNote')}</Text.Capture>
                <TokenList>
                    {networks.map((network) => (
                        <UsdcRow
                            key={network.id}
                            network={network}
                            seed={seed}
                            index={index}
                            hidden={hidden.includes(network.id)}
                            onToggle={() => toggle(network.id)}
                        />
                    ))}
                    {tokens.map((token) => (
                        <TokenList.ItemHide
                            key={`${token.contractIndex}.${token.id}`}
                            thumbnail={token.metadata.thumbnail?.url}
                            symbol={token.metadata.symbol}
                            onClick={() => removeToken(token.contractIndex, token.id, token?.metadata?.name)}
                        />
                    ))}
                </TokenList>
            </Page.Main>
        </Page>
    );
}

export default withSelectedCredential(ManageTokenList);
