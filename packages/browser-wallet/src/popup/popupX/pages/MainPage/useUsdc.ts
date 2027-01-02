import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useAsyncMemo } from 'wallet-common-helpers';
import { WalletCredential } from '@shared/storage/types';
import { addedTo, Balance, deriveAccount, getBalance, UsdcNetwork, usdcNetworks } from '@shared/usdc';
import { usdcIndex } from '@popup/popupX/pages/AgentWallet/payers';
import { useDecryptedSeedPhrase } from '@popup/shared/utils/seed-phrase-helpers';
import { credentialsAtom } from '@popup/store/account';
import { addedTokensAtom, hiddenUsdcAtom, networkConfigurationAtom } from '@popup/store/settings';

/** The networks with USDC, and what is needed to find the addresses of the selected Concordium account there. */
export function useUsdcAccount(credential: WalletCredential) {
    const seed = useDecryptedSeedPhrase();
    const { genesisHash } = useAtomValue(networkConfigurationAtom);
    const credentials = useAtomValue(credentialsAtom);
    const { loading, value: hidden } = useAtomValue(hiddenUsdcAtom);
    const { value: added } = useAtomValue(addedTokensAtom);
    const own = useAsyncMemo(
        async () => ({
            address: credential.address,
            index: await usdcIndex(credential.address, genesisHash, credentials),
        }),
        undefined,
        [credential.address, genesisHash, credentials]
    );
    return {
        // A network the owner hid should not show up for a moment.
        networks: loading ? [] : usdcNetworks(genesisHash),
        hidden,
        /** The same networks, each with a token that the owner added in the place of USDC. */
        tokens: addedTo(added, credential.address, usdcNetworks(genesisHash)),
        seed,
        // Never show the money of the account that was selected before.
        index: own?.address === credential.address ? own.index : undefined,
    };
}

const REFRESH = 20000;
/** What the account holds on one network, asked again every 20 seconds. */
export function useUsdcBalance(network: UsdcNetwork, seed?: string, index?: number) {
    const address = useMemo(
        () => (seed && index !== undefined ? deriveAccount(network, seed, index).address : undefined),
        [network, seed, index]
    );
    const [held, setHeld] = useState<Balance>();
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        setHeld(undefined);
        setFailed(false);
        if (!address) return undefined;
        let active = true;
        let timer: ReturnType<typeof setTimeout>;
        const load = () =>
            getBalance(network, address)
                .then(
                    (balance) => {
                        if (active) setHeld(balance);
                    },
                    () => active && setFailed(true)
                )
                .finally(() => {
                    if (active) timer = setTimeout(load, REFRESH);
                });
        load();
        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, [network, address]);
    return { held, failed };
}
