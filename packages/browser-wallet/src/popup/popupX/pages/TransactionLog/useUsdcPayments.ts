import { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useDecryptedSeedPhrase } from '@popup/shared/utils/seed-phrase-helpers';
import { credentialsAtom } from '@popup/store/account';
import { addedTokensAtom, networkConfigurationAtom } from '@popup/store/settings';
import { firstAccount, usdcIndex, usdcPayers } from '@popup/popupX/pages/AgentWallet/payers';
import { Payment, paymentsOf } from '@popup/popupX/pages/Base/payments';
import {
    addedTo,
    agentIndex,
    deriveAccount,
    findHistory,
    followMoves,
    followTransfers,
    loadHistory,
    loadTransfers,
    movesOf,
    usdcNetworks,
} from '@shared/usdc';

const REFRESH = 10000;
const shown = (list: Payment[]) => list.map(({ key, title, other }) => key + title + other).join();

/** The USDC payments of a Concordium account on every network. `onMissing` names the networks that do not answer. */
export default function useUsdcPayments(accountAddress: string, onMissing: (names: string) => void): Payment[] {
    const { t } = useTranslation('x', { keyPrefix: 'base' });
    const { genesisHash } = useAtomValue(networkConfigurationAtom);
    const credentials = useAtomValue(credentialsAtom);
    const seed = useDecryptedSeedPhrase();
    const { value: added } = useAtomValue(addedTokensAtom);
    const [payments, setPayments] = useState<Payment[]>([]);

    useEffect(() => {
        setPayments([]);
        const networks = usdcNetworks(genesisHash);
        if (!seed || !networks.length) return undefined;
        let active = true;
        let timer: ReturnType<typeof setTimeout>;
        const run = async () => {
            const index = await usdcIndex(accountAddress, genesisHash, credentials);
            const first = credentials.find((c) => c.address === firstAccount(credentials));
            const agents = await usdcPayers(genesisHash);
            const holders = [
                { name: first?.credName || t('owner'), index: 0 },
                ...(await Promise.all(
                    agents.map(async ({ name, payer }) => ({ name, index: await agentIndex(payer) }))
                )),
            ];
            const accounts = [...networks, ...addedTo(added, accountAddress, networks)].map((network) => ({
                network,
                address: deriveAccount(network, seed, index).address,
                names: new Map(
                    holders.map((h) => [deriveAccount(network, seed, h.index).address.toLowerCase(), h.name])
                ),
            }));
            // What this wallet knows already is there at once.
            const show = async () => {
                const all = await Promise.all(
                    accounts.map(async ({ network, address, names }) =>
                        paymentsOf(
                            t,
                            network,
                            address,
                            {
                                moves: network.token ? [] : await movesOf(network, address),
                                transfers: await loadTransfers(network, address),
                                found: await loadHistory(network, address),
                            },
                            (other) => names.get(other.toLowerCase())
                        )
                    )
                );
                // All networks are in this list, so a move is shown only where it left.
                const list = all
                    .flat()
                    .filter((p) => !p.isMove || p.out)
                    .sort((a, b) => b.time - a.time);
                if (active) setPayments((old) => (shown(old) === shown(list) ? old : list));
            };
            const follow = async () => {
                await Promise.all([
                    followMoves(),
                    // This follows the other tokens on the same network as well.
                    ...accounts
                        .filter(({ network }) => !network.token)
                        .map(({ network, address }) => followTransfers(network, address)),
                ]).catch(() => undefined);
                await show();
                if (active) timer = setTimeout(follow, REFRESH);
            };
            await show();
            const search = Promise.all(
                accounts.map(async ({ network, address }) => {
                    const answered = await findHistory(network, address).then(
                        () => true,
                        () => false
                    );
                    await show();
                    return answered ? [] : [network.name];
                })
            );
            await follow();
            const missing = (await search).flat();
            if (active && missing.length) onMissing([...new Set(missing)].join(', '));
        };
        run().catch(() => undefined);
        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, [accountAddress, genesisHash, credentials, seed, added]);
    return payments;
}
