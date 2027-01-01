import type { TokenDomain } from '@shared/evm/signing';

/** USDC on Base, XDC, Solana and NEAR. Only Circle's own contracts are used, and no other token is accepted. */
export type UsdcAsset = 'base:USDC' | 'xdc:USDC' | 'sol:USDC' | 'near:USDC';
type Common = {
    /** The name in limits. The policy of the companion uses the same names. */
    asset: UsdcAsset;
    /** The name of the network in x402 and in limits (CAIP-2). */
    id: string;
    name: string;
    /** What the network fee of a normal transfer is paid in. */
    coin: 'ETH' | 'XDC' | 'SOL' | 'NEAR';
    coinDecimals: number;
    rpc: string;
    explorer: string;
    /** What the explorer calls a transaction, if not `tx`. */
    explorerTx?: string;
    /** What the explorer needs behind each address, to show a test network. */
    explorerSuffix?: string;
};
export type EvmNetwork = Common & {
    kind: 'evm';
    chainId: number;
    /** Networks on top of Ethereum charge for the space there as well. */
    layerTwo: boolean;
    usdc: TokenDomain;
};
export type SolanaNetwork = Common & { kind: 'solana'; mint: string };
export type NearNetwork = Common & {
    kind: 'near';
    contract: string;
    /** A server that keeps old blocks. */
    archive: string;
};
export type UsdcNetwork = EvmNetwork | SolanaNetwork | NearNetwork;
export const USDC_DECIMALS = 6;

/** `coin` is what network fees are paid in. */
export type Balance = {
    usdc: bigint;
    coin: bigint;
    /** On NEAR an account can hold USDC before it exists. It cannot pay yet. */
    closed?: boolean;
};
export type Account = { address: string; privateKey: Uint8Array };
/** `nonce` tells when a transfer that did not arrive can never arrive. */
export type Signed = {
    hash: string;
    raw: string;
    nonce: number;
    /** A transaction that has to come first. It opens the account of the recipient. */
    first?: string;
};
/** What the owner confirms. */
export type PreparedTransfer = {
    to: string;
    amount: bigint;
    /** The most that the network can take, in its smallest unit. */
    fee: bigint;
    /** The recipient never held USDC, and the fee opens its token account. */
    opens?: boolean;
    /** The account of the recipient does not exist yet, and a first transaction opens it. */
    first?: boolean;
    sign: (account: Account) => Promise<Signed>;
};
export type SentTransfer = Signed & {
    /** `raw` is the signed transaction. Sending it again can never pay twice. */
    network: string;
    from: string;
    to: string;
    amount: string;
    time: number;
    status: 'sent' | 'done' | 'failed' | 'replaced';
};

export class NetworkError extends Error {
    /** `detail` is the whole refusal of a server. */
    constructor(message: string, public detail = '') {
        super(message);
    }
}
export async function rpc<T>(
    { name, rpc: url }: Pick<UsdcNetwork, 'name' | 'rpc'>,
    method: string,
    params: unknown
): Promise<T> {
    let reply: { result?: T; error?: { message?: string } };
    try {
        const response = await fetch(url, {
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
        throw new NetworkError(`${name} cannot be reached. Try again in a moment.`);
    }
    if (reply?.error)
        throw new NetworkError(
            String(reply.error.message ?? 'The request was refused.').slice(0, 200),
            JSON.stringify(reply.error)
        );
    if (reply?.result === undefined) throw new NetworkError(`${name} gave no answer. Try again in a moment.`);
    return reply.result;
}
