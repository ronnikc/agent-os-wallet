import { Buffer } from 'buffer/';
import { encodeCall, parseAddress } from '@shared/evm/signing';
import { parseNearAddress } from '@shared/near/wire';
import { metadataOf, newTokenProgram, parseSolanaAddress, toBase58, tokenProgram } from '@shared/solana/wire';
import * as near from './near';
import { base, baseSepolia, nearMainnet, solana, solanaDevnet } from './networks';
import { EvmNetwork, NearNetwork, NetworkError, rpc, SolanaNetwork, Token, UsdcNetwork } from './network';

const token = (symbol: string, name: string, contract: string, decimals = 6, program?: string): Token => ({
    contract,
    symbol,
    name,
    decimals,
    ...(program ? { program } : {}),
});
const euro = (contract: string) => token('EURC', 'EURC', contract);
const paypal = (contract: string) => token('PYUSD', 'PayPal USD', contract, 6, newTokenProgram);
/**
 * Tokens that the owner can add without looking for an address. Each one was compared with its issuer:
 * https://developers.circle.com/stablecoins/eurc-contract-addresses, https://tether.to/en/supported-protocols,
 * https://solana.com/pyusd, https://docs.cdp.coinbase.com for cbBTC, and the list of Optimism for what its bridge brings to Base.
 */
const lists: Record<string, Token[]> = {
    [base.id]: [
        euro('0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42'),
        token('USDT', 'Tether USD', '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2'),
        token('WETH', 'Wrapped Ether', '0x4200000000000000000000000000000000000006', 18),
        token('cbBTC', 'Coinbase Wrapped BTC', '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', 8),
    ],
    [solana.id]: [
        euro('HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr'),
        paypal('2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo'),
        token('USDT', 'Tether USD', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'),
    ],
    [nearMainnet.id]: [token('USDT', 'Tether USD', 'usdt.tether-token.near')],
    [baseSepolia.id]: [euro('0x808456652fdb597867f38412077A9182bf77359F')],
    [solanaDevnet.id]: [
        euro('HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr'),
        paypal('CXk2AMBfi3TwaEL2468s6zP8xq9NxTXjp9gjMgzeUynM'),
    ],
};
const same = (a: string, b: string) => a === b || (/^0x/.test(a) && a.toLowerCase() === b.toLowerCase());
export const knownTokens = ({ id }: Pick<UsdcNetwork, 'id'>): Token[] => lists[id] ?? [];
export const isKnown = (network: UsdcNetwork, contract: string) =>
    knownTokens(network).some((k) => same(k.contract, contract));

const views = new Map<string, UsdcNetwork>();
/** The same network, with a token in the place of USDC. Always the same object for the same token. */
export function withToken(network: UsdcNetwork, wanted: Token): UsdcNetwork {
    const key = JSON.stringify([network.id, wanted]);
    const made = views.get(key);
    if (made) return made;
    const { contract } = wanted;
    let view: UsdcNetwork;
    if (network.kind === 'evm') view = { ...network, token: wanted, usdc: { ...network.usdc, contract } };
    else view = { ...network, token: wanted, ...(network.kind === 'solana' ? { mint: contract } : { contract }) };
    views.set(key, view);
    return view;
}
/** Whether two views of networks are about the same token, or both about USDC. */
export const sameToken = (a?: Token, b?: Token) => (a && b ? same(a.contract, b.contract) : a === b);
const usdcAddress = (network: UsdcNetwork) => {
    if (network.kind === 'evm') return network.usdc.contract;
    return network.kind === 'solana' ? network.mint : network.contract;
};

const noToken = ({ name }: UsdcNetwork) => new NetworkError(`There is no token with this address on ${name}.`);
const unsupported = () => new NetworkError('This token has rules that this wallet does not support.');
/** A name that anyone can choose. It must not change the text around it. */
const clean = (text: unknown, most: number) =>
    String(text ?? '')
        .replace(/[\p{C}\p{Z}\s]+/gu, ' ')
        .trim()
        .slice(0, most);
const lookalikes: Record<string, string> = { с: 'c', С: 'c', ϲ: 'c', ѕ: 's', Ѕ: 's', ԁ: 'd', υ: 'u', '₮': 't', $: 's' };
const plain = (text: string) =>
    [...text.normalize('NFKD')]
        .map((c) => lookalikes[c] ?? c)
        .join('')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
/** Anyone can name a token like a well-known one. That is how people are made to send the real one for nothing. */
function refuseCopies(network: UsdcNetwork, found: Token) {
    const own = plain(found.symbol);
    const mixed = /\p{Script=Latin}/u.test(found.symbol) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(found.symbol);
    const real = knownTokens(network).find((k) => plain(k.symbol) === own && !same(k.contract, found.contract));
    if (own === 'usdc' || ['usdc', 'usdcoin'].includes(plain(found.name)) || mixed || real)
        throw new NetworkError(
            `This is not the real ${mixed ? 'token' : real?.symbol ?? 'USDC'}. It only has the same name.`
        );
}

/** A text from a contract. Some old ones answer with 32 bytes instead. */
const utf8 = (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8');
function textOf(answer: string) {
    const bytes = Buffer.from(answer.slice(2), 'hex');
    if (bytes.length === 32) return utf8(bytes).replace(/\0+$/, '');
    if (bytes.length < 64) return '';
    const size = Number(BigInt(`0x${Buffer.from(bytes.subarray(32, 64)).toString('hex')}`));
    return utf8(bytes.subarray(64, 64 + Math.min(size, 200)));
}
/** A refusal of the network, and not a server that is down, means that there is no such token. */
const orNothing = (e: unknown) => {
    if (e instanceof NetworkError && e.detail) return undefined;
    throw e;
};
async function readOnEvm(network: EvmNetwork, address: string): Promise<Token> {
    const contract = parseAddress(network.coin === 'XDC' ? address.replace(/^xdc/i, '0x') : address);
    const call = (name: string) =>
        rpc<string>(network, 'eth_call', [{ to: contract, data: encodeCall(name) }, 'latest']).catch(orNothing);
    const [symbol, name, decimals] = await Promise.all(['symbol()', 'name()', 'decimals()'].map(call));
    if (!symbol || !decimals || !/^0x[0-9a-f]{64}$/i.test(decimals)) throw noToken(network);
    return { contract, symbol: textOf(symbol), name: textOf(name ?? '0x'), decimals: Number(BigInt(decimals)) };
}

type Extension = { extension: string; state?: Record<string, unknown> };
type Mint = { type: string; info: { decimals: number; extensions?: Extension[] } };
type Parsed = { owner: string; data: { parsed?: Mint } | [string, string] } | null;
const harmless = [
    'mintCloseAuthority',
    'permanentDelegate',
    'confidentialTransferMint',
    'confidentialTransferFeeConfig',
    'metadataPointer',
    'tokenMetadata',
    'groupPointer',
    'tokenGroup',
    'groupMemberPointer',
    'tokenGroupMember',
];
/** Whether a transfer moves exactly what the wallet shows. Tokens of the newer program can have other rules. */
function isSimple({ extension, state = {} }: Extension) {
    if (extension === 'transferHook') return state.programId === null;
    if (extension === 'defaultAccountState') return state.accountState === 'initialized';
    if (extension === 'pausableConfig') return state.paused === false;
    if (extension === 'transferFeeConfig')
        return ['olderTransferFee', 'newerTransferFee'].every(
            (age) => (state[age] as { transferFeeBasisPoints?: number })?.transferFeeBasisPoints === 0
        );
    return harmless.includes(extension);
}
async function readOnSolana(network: SolanaNetwork, address: string): Promise<Token> {
    const contract = parseSolanaAddress(address);
    const place = metadataOf(contract);
    const { value } = await rpc<{ value: Parsed[] }>(network, 'getMultipleAccounts', [
        [contract, place],
        { commitment: 'confirmed', encoding: 'jsonParsed' },
    ]);
    if (!Array.isArray(value) || value.length !== 2) throw new NetworkError('Unreadable answer.');
    const [mint, metadata] = value;
    const parsed = mint && !Array.isArray(mint.data) ? mint.data.parsed : undefined;
    if (!mint || parsed?.type !== 'mint' || ![tokenProgram, newTokenProgram].includes(mint.owner))
        throw noToken(network);
    const { decimals, extensions = [] } = parsed.info;
    if (!extensions.every(isSimple)) throw unsupported();
    let { name, symbol } = (extensions.find((e) => e.extension === 'tokenMetadata')?.state ?? {}) as {
        name?: string;
        symbol?: string;
    };
    if (!symbol && metadata && Array.isArray(metadata.data)) {
        // One byte, two keys, and then the name and the symbol, each after its length.
        const data = Buffer.from(metadata.data[0], 'base64');
        if (data.length > 69 && toBase58(new Uint8Array(data.subarray(33, 65))) === contract) {
            const end = 69 + Math.min(data.readUInt32LE(65), 200);
            name = utf8(data.subarray(69, end));
            if (data.length >= end + 4)
                symbol = utf8(data.subarray(end + 4, end + 4 + Math.min(data.readUInt32LE(end), 50)));
        }
    }
    const program = mint.owner === tokenProgram ? {} : { program: mint.owner };
    return { contract, symbol: symbol ?? '', name: name ?? '', decimals, ...program };
}

async function readOnNear(network: NearNetwork, address: string): Promise<Token> {
    const contract = parseNearAddress(address);
    const at = { ...network, contract };
    const found = await near
        .view<{ symbol: string; name: string; decimals: number }>(at, 'ft_metadata', {})
        .catch(orNothing);
    if (!found) throw noToken(network);
    const bounds = await near.view<{ min: string }>(at, 'storage_balance_bounds', {}).catch(orNothing);
    if (!bounds) throw unsupported();
    return { contract, symbol: found.symbol, name: found.name, decimals: found.decimals };
}

const readAny = (network: UsdcNetwork, address: string) => {
    if (network.kind === 'near') return readOnNear(network, address);
    return network.kind === 'solana' ? readOnSolana(network, address) : readOnEvm(network, address);
};
/** The maker of a newer token can change its rules after the owner added it. */
export async function checkRules(network: UsdcNetwork) {
    if (network.kind === 'solana' && network.token?.program) await readOnSolana(network, network.mint);
}
/** What a network says about a token. Names are only what its maker wrote, so copies of well-known ones are refused. */
export async function readToken(network: UsdcNetwork, address: string): Promise<Token> {
    const found = await readAny(network, address.trim());
    if (same(found.contract, usdcAddress(network)))
        throw new NetworkError(`USDC on ${network.name} is already in your list.`);
    const { decimals } = found;
    const read = { ...found, symbol: clean(found.symbol, 12), name: clean(found.name, 40) };
    if (!read.symbol || !Number.isInteger(decimals) || decimals < 0 || decimals > 30) throw noToken(network);
    refuseCopies(network, read);
    return read;
}

/** A token on the overview of one Concordium account. */
export type AddedToken = Token & { network: string; account: string };
export const isAdded = (list: AddedToken[], account: string, { id }: UsdcNetwork, contract: string) =>
    list.some((a) => a.account === account && a.network === id && same(a.contract, contract));
/** The added tokens of an account, as networks with the token in the place of USDC. */
export const addedTo = (list: AddedToken[], address: string, networks: UsdcNetwork[]) =>
    list.flatMap(({ account, network: id, ...added }) => {
        const network = networks.find((n) => n.id === id);
        return network && account === address ? [withToken(network, added)] : [];
    });
