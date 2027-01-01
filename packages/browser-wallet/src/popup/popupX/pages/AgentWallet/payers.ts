import { firstAgentPayer } from '@shared/usdc';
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
