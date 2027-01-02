import type { TokenDomain } from '@shared/evm/signing';

/** USDC on Base, XDC, Solana and NEAR. Agents pay only with it, and only Circle's own contracts are used. */
export type UsdcAsset = 'base:USDC' | 'xdc:USDC' | 'sol:USDC' | 'near:USDC';
/** Another token on one of the networks. The owner added it, and agents cannot use it. */
export type Token = {
    /** Its contract, or its mint on Solana. */
    contract: string;
    symbol: string;
    name: string;
    decimals: number;
    /** The program on Solana, if it is not the usual one for tokens. */
    program?: string;
};
type Common = {
    /** Set by `withToken`. The address of the token then takes the place of USDC. */
    token?: Token;
    /** The name in limits. The policy of the companion uses the same names. */
    asset: UsdcAsset;
    /** The name of the network in x402 and in limits (CAIP-2). */
    id: string;
    name: string;
    /** What the network fee of a normal transfer is paid in. */
    coin: 'ETH' | 'XDC' | 'SOL' | 'NEAR';
    coinDecimals: number;
    /** Whether the money there has no value. */
    test: boolean;
    rpc: string;
    /** A server of another operator, for when the first one is down or limits its visitors. */
    backup?: string;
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
    /** Who searches for payments, over how many blocks at once, and how often for the first search. */
    logs: { url: string; range: number; pages: number };
    usdc: TokenDomain;
};
export type SolanaNetwork = Common & { kind: 'solana'; mint: string };
export type NearNetwork = Common & {
    kind: 'near';
    contract: string;
    /** A server that keeps old blocks. */
    archive: string;
    /** Lists payments. There is none for the test network. */
    transfers?: string;
};
export type UsdcNetwork = EvmNetwork | SolanaNetwork | NearNetwork;
export const USDC_DECIMALS = 6;
/** What is counted on this network: USDC, or the token that was put in its place. */
export const unitOf = ({ token }: Pick<UsdcNetwork, 'token'>) => token ?? { symbol: 'USDC', decimals: USDC_DECIMALS };

/** `coin` is what network fees are paid in. */
export type Balance = {
    /** Or what the account holds of the token in its place. */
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
    /** If it is not USDC. */
    token?: Token;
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
export const notEnough = (network: UsdcNetwork) =>
    new NetworkError(`There is not enough ${unitOf(network).symbol} in this account.`);
type Reply<T> = { result?: T; error?: { message?: string } };
async function ask<T>(url: string, method: string, params: unknown): Promise<Reply<T>> {
    const response = await fetch(url, {
        method: 'POST',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(15000),
    });
    return response.json();
}
/** Free servers limit their visitors. That is no answer, unlike a refusal of the network itself. */
const isBusy = ({ error }: Reply<unknown>) =>
    /(rate|request|usage|plan).{0,20}limit|too many requests|access forbidden|can't route your request/i.test(
        String(error?.message ?? '')
    );
/** Ask the server of a network. Repeating a request never pays twice, because a signed transaction counts once. */
export async function rpc<T>(
    { name, rpc: first, backup }: Pick<UsdcNetwork, 'name' | 'rpc' | 'backup'>,
    method: string,
    params: unknown
): Promise<T> {
    let reply: Reply<T> | undefined = await ask<T>(first, method, params).catch(() => undefined);
    if (backup && (!reply || isBusy(reply))) reply = await ask<T>(backup, method, params).catch(() => reply);
    if (!reply) throw new NetworkError(`${name} cannot be reached. Try again in a moment.`);
    if (isBusy(reply)) throw new NetworkError(`The servers of ${name} are busy. Try again in a minute.`);
    if (reply.error)
        throw new NetworkError(
            String(reply.error.message ?? 'The request was refused.').slice(0, 200),
            JSON.stringify(reply.error)
        );
    if (reply.result === undefined) throw new NetworkError(`${name} gave no answer. Try again in a moment.`);
    return reply.result;
}
