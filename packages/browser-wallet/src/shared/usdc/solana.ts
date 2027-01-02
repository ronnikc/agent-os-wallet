import { Buffer } from 'buffer/';
import {
    blockhashOf,
    isKeyAddress,
    messageHash,
    messageOf,
    parseSolanaAddress,
    signMessage,
    solanaPublicKey,
    toBase58,
    tokenAccountOf,
    tokenProgram,
    transferMessage,
} from '@shared/solana/wire';
import {
    Account,
    Balance,
    NetworkError,
    notEnough,
    PreparedTransfer,
    rpc,
    SentTransfer,
    SolanaNetwork,
    unitOf,
} from './network';

const systemProgram = '11111111111111111111111111111111';
const confirmed = { commitment: 'confirmed' };
const finalized = { commitment: 'finalized' };
const unreadable = () => new NetworkError('Unreadable answer.');

type Info = { owner: string; lamports: number; data: [string, string] } | null;
export const readAccounts = async (network: SolanaNetwork, addresses: string[]) => {
    const options = { ...confirmed, encoding: 'base64' };
    const { value } = await rpc<{ value: Info[] }>(network, 'getMultipleAccounts', [addresses, options]);
    if (!Array.isArray(value) || value.length !== addresses.length) throw unreadable();
    return value;
};
const programOf = ({ token }: SolanaNetwork) => token?.program ?? tokenProgram;
const accountOf = (network: SolanaNetwork, owner: string) => tokenAccountOf(owner, network.mint, programOf(network));
/** What the standard token account of an owner holds, or undefined if it was never opened. */
function heldIn(network: SolanaNetwork, owner: string, info: Info) {
    if (!info) return undefined;
    const data = Buffer.from(info.data[0], 'base64');
    // An account at this address that is not open yet can hold some SOL.
    if (info.owner === systemProgram && !data.length) return undefined;
    const part = (from: number, to: number) => new Uint8Array(data.subarray(from, to));
    // Accounts of the newer program are longer, and say behind the usual part that they are accounts.
    const size = programOf(network) === tokenProgram ? data.length === 165 : data.length === 165 || data[165] === 2;
    if (info.owner !== programOf(network) || !size || toBase58(part(0, 32)) !== network.mint) throw unreadable();
    // Its owner can give a token account away or lock it. Then it no longer pays this address.
    if (toBase58(part(32, 64)) !== owner || data[108] !== 1)
        throw new NetworkError(`The ${unitOf(network).symbol} account of this address cannot be used.`);
    return BigInt(`0x${Buffer.from(part(64, 72).reverse()).toString('hex')}`);
}
export async function getBalance(network: SolanaNetwork, address: string): Promise<Balance> {
    const [held, wallet] = await readAccounts(network, [accountOf(network, address), address]);
    return { usdc: heldIn(network, address, held) ?? 0n, coin: BigInt(wallet?.lamports ?? 0) };
}
/** Whether USDC for this address arrives. An address has no check digits, so this also finds typing mistakes. */
export async function canReceive(network: SolanaNetwork, address: string) {
    const [info] = await readAccounts(network, [accountOf(network, address)]);
    return heldIn(network, address, info) !== undefined;
}
export const newBlockhash = async (network: SolanaNetwork) =>
    (
        await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>(network, 'getLatestBlockhash', [
            confirmed,
        ])
    ).value;

export const signatureFee = 5000n;
const limits = { units: 80000, microLamportsPerUnit: 50000n };
// The newer program does more for each transfer.
const largerLimits = { ...limits, units: 140000 };
// The network removes accounts that hold less than this.
export const smallestBalance = 890880n;
/** Everything that has to hold before the owner can confirm a transfer. */
export async function prepareTransfer(
    network: SolanaNetwork,
    from: string,
    recipient: string,
    amount: bigint
): Promise<PreparedTransfer> {
    const to = parseSolanaAddress(recipient);
    if (to === from) throw new NetworkError('This is the account that you are sending from.');
    if (to === network.mint || !isKeyAddress(to)) throw new NetworkError('Money sent to this address is lost.');
    if (amount <= 0n) throw new NetworkError('Enter an amount.');
    if (!network.id.endsWith((await rpc<string>(network, 'getGenesisHash', [])).slice(0, 32)))
        throw new NetworkError('The server belongs to another network.');
    const { usdc, coin } = await getBalance(network, from);
    if (usdc < amount) throw notEnough(network);
    const [info, wallet, own] = await readAccounts(network, [accountOf(network, to), to, accountOf(network, from)]);
    if (wallet && wallet.owner !== systemProgram) throw new NetworkError('Money sent to this address is lost.');
    const opens = heldIn(network, to, info) === undefined;
    if (coin === 0n)
        throw new NetworkError(`Sending needs a little ${network.coin} on ${network.name} for the network fee.`);
    // Every account of a token is as long as the one of the sender.
    const size = own ? Buffer.from(own.data[0], 'base64').length : 165;
    const rent = opens ? BigInt(await rpc<number>(network, 'getMinimumBalanceForRentExemption', [size])) : 0n;
    const limit = programOf(network) === tokenProgram ? limits : largerLimits;
    const fee = signatureFee + (BigInt(limit.units) * limit.microLamportsPerUnit) / 1000000n + rent;
    if (coin < fee + smallestBalance)
        throw new NetworkError(`There is not enough ${network.coin} on ${network.name} for the network fee.`);
    const sign = async (account: Account) => {
        const { blockhash, lastValidBlockHeight } = await newBlockhash(network);
        const { mint } = network;
        const { decimals } = unitOf(network);
        const token = { mint, decimals, program: programOf(network) };
        const transfer = { feePayer: from, from, to, amount, blockhash, open: opens };
        const { raw, signature } = signMessage(transferMessage({ ...transfer, ...token, ...limit }), account);
        return { raw, hash: signature, nonce: lastValidBlockHeight };
    };
    return { to, amount, fee, opens, sign };
}

export const broadcast = (network: SolanaNetwork, raw: string) =>
    rpc<string>(network, 'sendTransaction', [raw, { encoding: 'base64', preflightCommitment: 'confirmed' }]);
type Status = { err: unknown; confirmationStatus: string | null } | null;
type Epoch = { absoluteSlot: number; blockHeight: number };
const finalEpoch = (network: SolanaNetwork) => rpc<Epoch>(network, 'getEpochInfo', [finalized]);
// Wait well past the last possible block, because a public server spreads its requests over several nodes.
const blocksAfter = 150;
export async function follow(network: SolanaNetwork, t: SentTransfer): Promise<SentTransfer['status']> {
    const final = await finalEpoch(network);
    const { context, value } = await rpc<{ context: { slot: number }; value: Status[] }>(
        network,
        'getSignatureStatuses',
        [[t.hash], { searchTransactionHistory: true }]
    );
    const [status] = value;
    if (status) {
        // Before that it can still disappear.
        if (status.confirmationStatus !== 'finalized') return 'sent';
        return status.err ? 'failed' : 'done';
    }
    if (final.blockHeight > t.nonce + blocksAfter) return context.slot >= final.absoluteSlot ? 'replaced' : 'sent';
    await broadcast(network, t.raw).catch(() => undefined);
    return 'sent';
}

type Entry = { signature: string; slot: number; err: unknown; blockTime: number | null };
const page = 1000;
const mostPages = 5;
// The clocks of this computer and of the network can differ.
const clockMargin = 600;
/** Messages of transactions that were read before. What is final never changes. */
const known = new Map<string, string>();
async function search(network: SolanaNetwork, payer: string, hash: string, since: number, slot: number) {
    const source = tokenAccountOf(payer, network.mint);
    const look = async (before?: string, pages = 1): Promise<Entry | undefined> => {
        const options = { ...finalized, minContextSlot: slot, limit: page, ...(before ? { before } : {}) };
        const list = await rpc<Entry[]>(network, 'getSignaturesForAddress', [source, options]);
        const recent = list.filter((e) => e.blockTime === null || e.blockTime > since / 1000 - clockMargin);
        // eslint-disable-next-line no-restricted-syntax
        for (const entry of recent) {
            if (!known.has(entry.signature)) {
                // eslint-disable-next-line no-await-in-loop
                const found = await rpc<{ transaction: [string, string] } | null>(network, 'getTransaction', [
                    entry.signature,
                    { ...finalized, encoding: 'base64', maxSupportedTransactionVersion: 0 },
                ]);
                if (!found) throw unreadable();
                known.set(entry.signature, messageHash(messageOf(found.transaction[0])));
            }
            if (known.get(entry.signature) === hash) return entry;
        }
        if (list.length < page || recent.length < list.length) return undefined;
        if (pages === mostPages) throw new NetworkError('There are too many transactions to search.');
        return look(list[list.length - 1].signature, pages + 1);
    };
    return look();
}
export type Payment = { ok: boolean; block: string } | 'absent' | undefined;
/**
 * Whether a payment that the agent handed out was collected. The service that collects it adds its own signature, so only
 * the message is known in advance. `absent` needs proof: the payment expired, and a later search did not find it.
 */
export async function readPayment(
    network: SolanaNetwork,
    payer: string,
    message: Uint8Array,
    signedAt: number,
    expired: number
): Promise<Payment> {
    const hash = messageHash(message);
    const result = async ({ err, slot }: Entry) => {
        const options = { ...finalized, transactionDetails: 'none', rewards: false };
        const { blockhash } = await rpc<{ blockhash: string }>(network, 'getBlock', [
            slot,
            { ...options, maxSupportedTransactionVersion: 0 },
        ]);
        return { ok: !err, block: solanaPublicKey(blockhash) };
    };
    const { absoluteSlot } = await finalEpoch(network);
    const found = await search(network, payer, hash, signedAt, absoluteSlot);
    if (found) return result(found);
    const time = await rpc<number | null>(network, 'getBlockTime', [absoluteSlot]);
    if (!time || time * 1000 <= expired) return undefined;
    // Time alone is no proof, because the network counts in blocks.
    const { value } = await rpc<{ value: boolean }>(network, 'isBlockhashValid', [
        blockhashOf(message),
        { ...finalized, minContextSlot: absoluteSlot },
    ]);
    if (value !== false) return undefined;
    const late = await search(network, payer, hash, signedAt, absoluteSlot);
    return late ? result(late) : 'absent';
}
