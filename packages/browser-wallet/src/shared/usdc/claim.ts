import { encodeCall, signTransaction } from '@shared/evm/signing';
import { isUnderway, Move, moveAlarm, readMessage, serviceOf } from './bridge';
import * as evm from './evm';
import { Account, EvmNetwork, NetworkError, rpc, Signed, UsdcNetwork } from './network';
import { usdcNetworkOf } from './networks';
import { exclusive, loadMoves, loadSent, saveMoves } from './store';

/**
 * Circle delivers a move, but it does not have to be Circle. What it signed says who receives how much, and anyone can
 * hand it to the other network. So if Circle does not deliver, the owner can. The network accepts it only once.
 */
export type PreparedClaim = {
    target: EvmNetwork;
    /** What arrives. */
    amount: bigint;
    /** The most that the network can take, in its coin. */
    coinFee: bigint;
    sign: (account: Account) => Promise<Signed>;
};
/** Solana needs more than this for a delivery, so only the others have it. */
export const canClaim = (network: UsdcNetwork): network is EvmNetwork =>
    network.kind === 'evm' && !!serviceOf(network).transmitter;

// https://developers.circle.com/cctp/references/technical-guide
const parts = {
    source: [4, 4],
    target: [8, 4],
    nonce: [12, 32],
    messenger: [76, 32],
    recipient: [184, 32],
    amount: [216, 32],
    fee: [312, 32],
    expires: [344, 32],
};
const readPart = (message: string, name: keyof typeof parts) => {
    const [start, length] = parts[name];
    return `0x${message.slice(2 + start * 2, 2 + (start + length) * 2)}`;
};
const isBytes = (value: unknown, least: number): value is string =>
    typeof value === 'string' && value.length >= 2 + least * 2 && /^0x([0-9a-f]{2})+$/i.test(value);
const word = (address: string) => address.slice(2).toLowerCase().padStart(64, '0');
/** The call that hands over what Circle signed. */
export function claimCall(message: string, attestation: string) {
    const words = (bytes: string) => {
        const hex = bytes.slice(2);
        const padded = hex.padEnd(Math.ceil(hex.length / 64) * 64, '0').match(/.{64}/g) ?? [];
        return [BigInt(hex.length / 2), ...padded.map((w) => `0x${w}`)];
    };
    const first = words(message);
    return encodeCall(
        'receiveMessage(bytes,bytes)',
        64n,
        BigInt(64 + first.length * 32),
        ...first,
        ...words(attestation)
    );
}

/** Everything that has to hold before the owner can deliver a move. */
export async function prepareClaim(move: Move): Promise<PreparedClaim> {
    const [source, target] = [usdcNetworkOf(move.source), usdcNetworkOf(move.target)];
    if (!source || !target || !canClaim(target) || move.deposit || move.status !== 'delivering')
        throw new NetworkError('This cannot be delivered from here.');
    const [here, there] = [serviceOf(source), serviceOf(target)];
    const transmitter = there.transmitter as string;
    const found = await readMessage(source, move.hash).catch(() => undefined);
    const { message, attestation } = found ?? {};
    if (found?.status !== 'complete' || !isBytes(message, 376) || !isBytes(attestation, 65))
        throw new NetworkError('Circle has not confirmed this yet. Try again in a few minutes.');
    const burned = BigInt(move.amount) - BigInt(move.fee);
    const fee = BigInt(readPart(message, 'fee'));
    if (
        BigInt(readPart(message, 'source')) !== BigInt(here.domain) ||
        BigInt(readPart(message, 'target')) !== BigInt(there.domain) ||
        readPart(message, 'messenger').toLowerCase() !== `0x${word(there.messenger as string)}` ||
        readPart(message, 'recipient').toLowerCase() !== `0x${word(move.to)}` ||
        BigInt(readPart(message, 'amount')) !== burned ||
        fee > BigInt(move.delivery)
    )
        throw new NetworkError('Circle gave an answer that belongs to another move.');
    await evm.requireNetwork(target);
    const nonce = readPart(message, 'nonce');
    const ask = async (data: string) =>
        evm.number(await rpc(target, 'eth_call', [{ to: transmitter, data }, 'latest']));
    if ((await ask(encodeCall('usedNonces(bytes32)', nonce))) !== 0n)
        throw new NetworkError(`It has already arrived on ${target.name}.`);
    const expires = BigInt(readPart(message, 'expires'));
    if (expires && expires <= evm.number(await rpc(target, 'eth_blockNumber', []))) {
        await fetch(`${here.api}/v2/reattest/${nonce}`, {
            method: 'POST',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            signal: AbortSignal.timeout(15000),
        }).catch(() => undefined);
        throw new NetworkError('Circle has to confirm this again. Try again in a few minutes.');
    }
    const { coin } = await evm.getBalance(target, move.to);
    const poor = new NetworkError(`This needs a little ${target.coin} on ${target.name} for the network fee.`);
    if (coin === 0n) throw poor;
    const data = claimCall(message, attestation);
    const used = evm.number(await rpc(target, 'eth_estimateGas', [{ from: move.to, to: transmitter, data }]));
    const gas = (used * 13n) / 10n;
    const size = BigInt(data.length / 2) + evm.signedSize;
    const costs = await evm.readCosts(target, move.to, size);
    const coinFee = gas * costs.maxFeePerGas + costs.layerOne;
    if (coin < coinFee) throw poor;
    return {
        target,
        amount: burned - fee,
        coinFee,
        sign: async ({ privateKey }) => ({
            ...signTransaction(
                {
                    chainId: target.chainId,
                    nonce: costs.nonce,
                    maxFeePerGas: costs.maxFeePerGas,
                    maxPriorityFeePerGas: costs.tip,
                    gas,
                    to: transmitter,
                    value: 0n,
                    data,
                },
                privateKey
            ),
            nonce: costs.nonce,
        }),
    };
}

/** Sign and send the delivery. `followMoves` finds out whether it, or the one of Circle, was first. */
export const sendClaim = (account: Account, { hash }: Move, prepared: PreparedClaim) =>
    exclusive(async () => {
        const all = await loadMoves();
        const move = all.find((m) => m.hash === hash);
        const { target } = prepared;
        if (!move || move.target !== target.id || move.to !== account.address)
            throw new NetworkError('This account cannot sign this transaction.');
        if (move.status !== 'delivering') throw new NetworkError(`It has already arrived on ${target.name}.`);
        const open = (await loadSent()).some(
            (t) => t.network === target.id && t.from === account.address && t.status === 'sent'
        );
        if (open || all.some((m) => isUnderway(m, target, account.address)))
            throw new NetworkError('Wait until the last transfer is confirmed.');
        const claim = { ...(await prepared.sign(account)), status: 'sent' as const };
        await saveMoves(all.map((m) => (m === move ? { ...m, claim } : m)));
        chrome.alarms.create(moveAlarm, { periodInMinutes: 1 });
        await evm.broadcast(target, claim.raw).catch(() => undefined);
    });
