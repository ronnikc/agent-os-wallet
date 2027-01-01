import { testnet } from '@shared/constants/networkConfiguration';
import { encodeCall, EvmAccount, parseAddress, signTransaction, TokenDomain } from './signing';

/** USDC on Base and XDC. Only Circle's own contracts are used, and no other token is accepted. */
export type UsdcAsset = 'base:USDC' | 'xdc:USDC';
export type BaseNetwork = {
    /** The name in limits. The policy of the companion uses the same names. */
    asset: UsdcAsset;
    /** The name of the network in x402 and in limits (CAIP-2). */
    id: string;
    name: string;
    chainId: number;
    /** What the network fee of a normal transfer is paid in. */
    coin: 'ETH' | 'XDC';
    /** Networks on top of Ethereum charge for the space there as well. */
    layerTwo: boolean;
    rpc: string;
    explorer: string;
    usdc: TokenDomain;
};
export const USDC_DECIMALS = 6;
// https://developers.circle.com/stablecoins/usdc-contract-addresses
export const baseSepolia: BaseNetwork = {
    asset: 'base:USDC',
    id: 'eip155:84532',
    name: 'Base Sepolia',
    chainId: 84532,
    coin: 'ETH',
    layerTwo: true,
    rpc: 'https://sepolia.base.org',
    explorer: 'https://sepolia.basescan.org',
    usdc: { name: 'USDC', version: '2', chainId: 84532, contract: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' },
};
export const xdcApothem: BaseNetwork = {
    asset: 'xdc:USDC',
    id: 'eip155:51',
    name: 'XDC Apothem',
    chainId: 51,
    coin: 'XDC',
    layerTwo: false,
    rpc: 'https://rpc.apothem.network',
    explorer: 'https://testnet.xdcscan.com',
    usdc: { name: 'USDC', version: '2', chainId: 51, contract: '0xb5AB69F7bBada22B28e79C8FFAECe55eF1c771D4' },
};
const testNetworks = [baseSepolia, xdcApothem];
const none: BaseNetwork[] = [];
/** The networks with USDC next to a Concordium network. Mainnet follows after the tests. Always the same list object. */
export const usdcNetworks = (genesisHash?: string) => (genesisHash === testnet.genesisHash ? testNetworks : none);
export const isUsdcAsset = (asset: string): asset is UsdcAsset => testNetworks.some((n) => n.asset === asset);

/** The accounts of this wallet on Base and XDC. Both networks use the same addresses. The agent never pays from the account of the owner. */
export const accountIndex = { owner: 0, agent: 1 } as const;
export type BaseRole = keyof typeof accountIndex;

const gasOracle = '0x420000000000000000000000000000000000000F';
const signedSize = 250n;

export class BaseError extends Error {}

async function rpc<T>(network: BaseNetwork, method: string, params: unknown[]): Promise<T> {
    let reply: { result?: T; error?: { message?: string } };
    try {
        const response = await fetch(network.rpc, {
            method: 'POST',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal: AbortSignal.timeout(15000),
        });
        reply = await response.json();
    } catch {
        throw new BaseError(`${network.name} cannot be reached. Try again in a moment.`);
    }
    if (reply?.error) throw new BaseError(String(reply.error.message ?? 'The request was refused.').slice(0, 200));
    if (reply?.result === undefined) throw new BaseError(`${network.name} gave no answer. Try again in a moment.`);
    return reply.result;
}
function number(value: unknown): bigint {
    if (typeof value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(value)) throw new BaseError('Unreadable answer.');
    return BigInt(value);
}
const call = async (network: BaseNetwork, to: string, data: string, block = 'latest') =>
    number(await rpc(network, 'eth_call', [{ to, data }, block]));

/** `coin` is what network fees are paid in. */
export type BaseBalance = { usdc: bigint; coin: bigint };
export async function getBalance(network: BaseNetwork, address: string): Promise<BaseBalance> {
    const [usdc, coin] = await Promise.all([
        call(network, network.usdc.contract, encodeCall('balanceOf(address)', address)),
        rpc(network, 'eth_getBalance', [address, 'latest']).then(number),
    ]);
    return { usdc, coin };
}

/** Whether a signed permission was already used. Every permission has its own random number. */
export const isUsed = async (network: BaseNetwork, from: string, nonce: string, block = 'latest') =>
    (await call(
        network,
        network.usdc.contract,
        encodeCall('authorizationState(address,bytes32)', from, nonce),
        block
    )) === 1n;
async function readBlock(network: BaseNetwork, which: 'latest' | 'finalized') {
    const found = await rpc<{ number: string; timestamp: string; hash: string }>(network, 'eth_getBlockByNumber', [
        which,
        false,
    ]);
    if (!/^0x[0-9a-f]{64}$/.test(found.hash)) throw new BaseError('Unreadable answer.');
    return {
        tag: `0x${number(found.number).toString(16)}`,
        time: Number(number(found.timestamp)),
        hash: found.hash,
    };
}
/** Ask about one named block, because a public server spreads its requests over several nodes. */
export const latestBlock = (network: BaseNetwork) => readBlock(network, 'latest');
/** The newest block that can no longer change, with its time in seconds. */
export const finalBlock = (network: BaseNetwork) => readBlock(network, 'finalized');

export type PreparedTransfer = {
    to: string;
    amount: bigint;
    nonce: number;
    gas: bigint;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
    /** The most that the network can take, in wei. */
    fee: bigint;
};
/** Everything that has to hold before the owner can confirm a transfer of USDC. */
export async function prepareTransfer(
    network: BaseNetwork,
    from: string,
    recipient: string,
    amount: bigint
): Promise<PreparedTransfer> {
    // XDC also writes its addresses with the letters xdc in front.
    const to = parseAddress(network.coin === 'XDC' ? recipient.replace(/^xdc/i, '0x') : recipient);
    if (to === parseAddress(from)) throw new BaseError('This is the account that you are sending from.');
    if (to === parseAddress(network.usdc.contract) || /^0x0{40}$/.test(to))
        throw new BaseError('Money sent to this address is lost.');
    if (amount <= 0n) throw new BaseError('Enter an amount.');
    if (number(await rpc(network, 'eth_chainId', [])) !== BigInt(network.chainId))
        throw new BaseError('The server belongs to another network.');
    const { usdc, coin } = await getBalance(network, from);
    if (usdc < amount) throw new BaseError('There is not enough USDC in this account.');
    const data = encodeCall('transfer(address,uint256)', to, amount);
    const [nonce, tip, last, layerOne] = await Promise.all([
        rpc(network, 'eth_getTransactionCount', [from, 'pending']).then(number),
        rpc(network, 'eth_maxPriorityFeePerGas', []).then(number),
        rpc<{ baseFeePerGas: string }>(network, 'eth_getBlockByNumber', ['latest', false]),
        network.layerTwo ? call(network, gasOracle, encodeCall('getL1FeeUpperBound(uint256)', signedSize)) : 0n,
    ]);
    if (coin === 0n)
        throw new BaseError(`Sending needs a little ${network.coin} on ${network.name} for the network fee.`);
    const used = number(await rpc(network, 'eth_estimateGas', [{ from, to: network.usdc.contract, data }]));
    const gas = (used * 12n) / 10n;
    const maxFeePerGas = number(last.baseFeePerGas) * 2n + tip;
    const fee = gas * maxFeePerGas + layerOne;
    if (coin < fee) throw new BaseError(`There is not enough ${network.coin} on ${network.name} for the network fee.`);
    return { to, amount, nonce: Number(nonce), gas, maxFeePerGas, maxPriorityFeePerGas: tip, fee };
}

export type SentTransfer = {
    hash: string;
    /** The signed transaction. Sending it again can never pay twice. */
    raw: string;
    network: string;
    from: string;
    to: string;
    amount: string;
    nonce: number;
    time: number;
    status: 'sent' | 'done' | 'failed' | 'replaced';
};
const storage = 'baseTransfersV1';
const load = async (): Promise<SentTransfer[]> => (await chrome.storage.local.get(storage))[storage] ?? [];
const save = (all: SentTransfer[]) => chrome.storage.local.set({ [storage]: all.slice(0, 200) });
export const loadTransfers = async (network: BaseNetwork, from: string) =>
    (await load()).filter((t) => t.network === network.id && t.from === from);
const exclusive = <T>(task: () => Promise<T>): Promise<T> => navigator.locks.request('base-transfer', task);

const broadcast = (network: BaseNetwork, raw: string) => rpc<string>(network, 'eth_sendRawTransaction', [raw]);

/** Sign and send what the owner confirmed. It is recorded first, so a lost answer never leads to a second payment. */
export const sendTransfer = (network: BaseNetwork, account: EvmAccount, prepared: PreparedTransfer) =>
    exclusive(async () => {
        const all = await load();
        const open = (t: SentTransfer) => t.network === network.id && t.from === account.address && t.status === 'sent';
        if (all.some(open)) throw new BaseError('Wait until the last transfer is confirmed.');
        const signed = signTransaction(
            {
                chainId: network.chainId,
                nonce: prepared.nonce,
                maxFeePerGas: prepared.maxFeePerGas,
                maxPriorityFeePerGas: prepared.maxPriorityFeePerGas,
                gas: prepared.gas,
                to: network.usdc.contract,
                value: 0n,
                data: encodeCall('transfer(address,uint256)', prepared.to, prepared.amount),
            },
            account.privateKey
        );
        const sent: SentTransfer = {
            ...signed,
            network: network.id,
            from: account.address,
            to: prepared.to,
            amount: prepared.amount.toString(),
            nonce: prepared.nonce,
            time: Date.now(),
            status: 'sent',
        };
        await save([sent, ...all]);
        // A refusal or a lost answer is cleared up by `followTransfers`, which asks the chain.
        await broadcast(network, signed.raw).catch(() => undefined);
        return sent;
    });

async function follow(network: BaseNetwork, t: SentTransfer): Promise<SentTransfer['status']> {
    const receipt = () => rpc<{ status: string } | null>(network, 'eth_getTransactionReceipt', [t.hash]);
    const result = (r: { status: string }) => (number(r.status) === 1n ? 'done' : 'failed');
    const found = await receipt();
    if (found) return result(found);
    if (number(await rpc(network, 'eth_getTransactionCount', [t.from, 'latest'])) > BigInt(t.nonce)) {
        // The number of this transfer was used. Look again, because it may have arrived between the two questions.
        const late = await receipt();
        return late ? result(late) : 'replaced';
    }
    await broadcast(network, t.raw).catch(() => undefined);
    return 'sent';
}
/** Ask the chain about open transfers, and send the same transaction again if it got lost. */
export const followTransfers = (network: BaseNetwork, from: string) =>
    exclusive(async () => {
        const all = await load();
        const next = await Promise.all(
            all.map(async (t) =>
                t.network === network.id && t.from === from && t.status === 'sent'
                    ? { ...t, status: await follow(network, t) }
                    : t
            )
        );
        await save(next);
        return next.filter((t) => t.network === network.id && t.from === from);
    });
