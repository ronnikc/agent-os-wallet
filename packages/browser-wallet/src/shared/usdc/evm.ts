import { encodeCall, parseAddress, signTransaction } from '@shared/evm/signing';
import { Account, Balance, EvmNetwork, NetworkError, notEnough, PreparedTransfer, rpc, SentTransfer } from './network';

const gasOracle = '0x420000000000000000000000000000000000000F';
export const signedSize = 250n;

export function number(value: unknown): bigint {
    if (typeof value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(value)) throw new NetworkError('Unreadable answer.');
    return BigInt(value);
}
const call = async (network: EvmNetwork, to: string, data: string, block = 'latest') =>
    number(await rpc(network, 'eth_call', [{ to, data }, block]));

export async function getBalance(network: EvmNetwork, address: string): Promise<Balance> {
    const [usdc, coin] = await Promise.all([
        call(network, network.usdc.contract, encodeCall('balanceOf(address)', address)),
        rpc(network, 'eth_getBalance', [address, 'latest']).then(number),
    ]);
    return { usdc, coin };
}

/** Whether a signed permission was already used. Every permission has its own random number. */
export const isUsed = async (network: EvmNetwork, from: string, nonce: string, block = 'latest') =>
    (await call(
        network,
        network.usdc.contract,
        encodeCall('authorizationState(address,bytes32)', from, nonce),
        block
    )) === 1n;
async function readBlock(network: EvmNetwork, which: 'latest' | 'finalized') {
    const found = await rpc<{ number: string; timestamp: string; hash: string }>(network, 'eth_getBlockByNumber', [
        which,
        false,
    ]);
    if (!/^0x[0-9a-f]{64}$/.test(found.hash)) throw new NetworkError('Unreadable answer.');
    return {
        tag: `0x${number(found.number).toString(16)}`,
        time: Number(number(found.timestamp)),
        hash: found.hash,
    };
}
/** Ask about one named block, because a public server spreads its requests over several nodes. */
export const latestBlock = (network: EvmNetwork) => readBlock(network, 'latest');
/** The newest block that can no longer change, with its time in seconds. */
export const finalBlock = (network: EvmNetwork) => readBlock(network, 'finalized');

/** What the next transactions of an account cost. `sizes` are their lengths in bytes. */
export async function readCosts(network: EvmNetwork, from: string, ...sizes: bigint[]) {
    const [nonce, tip, last, ...layerOne] = await Promise.all([
        rpc(network, 'eth_getTransactionCount', [from, 'pending']).then(number),
        rpc(network, 'eth_maxPriorityFeePerGas', []).then(number),
        rpc<{ baseFeePerGas: string }>(network, 'eth_getBlockByNumber', ['latest', false]),
        ...sizes.map((size) =>
            network.layerTwo ? call(network, gasOracle, encodeCall('getL1FeeUpperBound(uint256)', size)) : 0n
        ),
    ]);
    const maxFeePerGas = number(last.baseFeePerGas) * 2n + tip;
    return { nonce: Number(nonce), tip, maxFeePerGas, layerOne: layerOne.reduce((sum, fee) => sum + fee, 0n) };
}
export async function requireNetwork(network: EvmNetwork) {
    if (number(await rpc(network, 'eth_chainId', [])) !== BigInt(network.chainId))
        throw new NetworkError('The server belongs to another network.');
}

/** Everything that has to hold before the owner can confirm a transfer. */
export async function prepareTransfer(
    network: EvmNetwork,
    from: string,
    recipient: string,
    amount: bigint
): Promise<PreparedTransfer> {
    // XDC also writes its addresses with the letters xdc in front.
    const to = parseAddress(network.coin === 'XDC' ? recipient.replace(/^xdc/i, '0x') : recipient);
    if (to === parseAddress(from)) throw new NetworkError('This is the account that you are sending from.');
    if (to === parseAddress(network.usdc.contract) || /^0x0{40}$/.test(to))
        throw new NetworkError('Money sent to this address is lost.');
    if (amount <= 0n) throw new NetworkError('Enter an amount.');
    await requireNetwork(network);
    const { usdc, coin } = await getBalance(network, from);
    if (usdc < amount) throw notEnough(network);
    const data = encodeCall('transfer(address,uint256)', to, amount);
    const { nonce, tip, maxFeePerGas, layerOne } = await readCosts(network, from, signedSize);
    if (coin === 0n)
        throw new NetworkError(`Sending needs a little ${network.coin} on ${network.name} for the network fee.`);
    const transaction = { from, to: network.usdc.contract, data };
    if (network.token) {
        // Some tokens say no with an answer, and the transaction still goes through.
        const answer = await rpc<string>(network, 'eth_call', [transaction, 'latest']);
        if (answer !== '0x' && number(answer) !== 1n) throw new NetworkError('This token refuses the transfer.');
    }
    const used = number(await rpc(network, 'eth_estimateGas', [transaction]));
    const gas = (used * 12n) / 10n;
    const fee = gas * maxFeePerGas + layerOne;
    if (coin < fee)
        throw new NetworkError(`There is not enough ${network.coin} on ${network.name} for the network fee.`);
    const sign = async ({ privateKey }: Account) => ({
        ...signTransaction(
            {
                chainId: network.chainId,
                nonce,
                maxFeePerGas,
                maxPriorityFeePerGas: tip,
                gas,
                to: network.usdc.contract,
                value: 0n,
                data,
            },
            privateKey
        ),
        nonce,
    });
    return { to, amount, fee, sign };
}

export const broadcast = (network: EvmNetwork, raw: string) => rpc<string>(network, 'eth_sendRawTransaction', [raw]);
export async function follow(network: EvmNetwork, t: SentTransfer): Promise<SentTransfer['status']> {
    const receipt = () => rpc<{ status: string } | null>(network, 'eth_getTransactionReceipt', [t.hash]);
    const result = (r: { status: string }) => (number(r.status) === 1n ? 'done' : 'failed');
    const found = await receipt();
    if (found) return result(found);
    // Only what can no longer change counts, because the answers can come from different servers.
    if (number(await rpc(network, 'eth_getTransactionCount', [t.from, 'finalized'])) > BigInt(t.nonce)) {
        // The number of this transfer was used. Look again, because it may have arrived between the two questions.
        const late = await receipt();
        return late ? result(late) : 'replaced';
    }
    await broadcast(network, t.raw).catch(() => undefined);
    return 'sent';
}
