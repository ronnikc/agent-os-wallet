import { CreationStatus, WalletCredential } from '@shared/storage/types';
import { agentIndex, firstAgentPayer } from '@shared/usdc';
import { isComplete, loadIds } from './agentId';
import { loadAgents, loadPayers } from './live';

/** The Concordium accounts of all agents that have USDC accounts here, now or earlier. */
export async function usdcPayers(network: string): Promise<{ payer: string; name: string }[]> {
    const agents = await loadAgents();
    const all = [
        ...agents.flatMap(({ grant }) => (grant ? [grant] : [])),
        ...(await loadPayers()),
        ...(await loadIds(network)).filter(isComplete),
    ].filter((p) => p.network === network);
    const first = await firstAgentPayer();
    if (first && !all.some(({ payer }) => payer === first)) all.push({ network, payer: first, name: 'Earlier agent' });
    return all.filter((p, i) => all.findIndex(({ payer }) => payer === p.payer) === i);
}

/**
 * The first Concordium account of this wallet keeps the USDC accounts with number 0. They hold the money of the owner
 * from before every Concordium account got its own.
 */
export const firstAccount = (all: WalletCredential[]) =>
    all.find(({ status }) => status === CreationStatus.Confirmed)?.address;
/** The number of the USDC accounts that belong to a Concordium account. */
export async function usdcIndex(address: string, network: string, all: WalletCredential[]) {
    if (address !== firstAccount(all)) return agentIndex(address);
    const agents = await usdcPayers(network);
    return agents.some(({ payer }) => payer === address) ? agentIndex(address) : 0;
}
