import type { Move } from './bridge';
import type { SentTransfer } from './network';

const read = async <T>(key: string): Promise<T[]> => (await chrome.storage.local.get(key))[key] ?? [];
const write = (key: string, all: unknown[]) => chrome.storage.local.set({ [key]: all.slice(0, 200) });

export const loadSent = () => read<SentTransfer>('baseTransfersV1');
export const saveSent = (all: SentTransfer[]) => write('baseTransfersV1', all);
/** USDC on its way to another network. */
export const loadMoves = () => read<Move>('usdcMovesV1');
export const saveMoves = (all: Move[]) => write('usdcMovesV1', all);
/** Everything that leaves an account waits for this, in the window and in the background. */
export const exclusive = <T>(task: () => Promise<T>): Promise<T> => navigator.locks.request('base-transfer', task);
