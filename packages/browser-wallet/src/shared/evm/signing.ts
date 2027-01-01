/* eslint-disable import/extensions */
import { Buffer } from 'buffer/';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 as keccak } from '@noble/hashes/sha3.js';
import { HDKey } from '@scure/bip32';

/** Keys, addresses and signatures of Ethereum-type chains. No network access. */
export type EvmAccount = { address: string; privateKey: Uint8Array };
type Bytes = Uint8Array;

const utf8 = (value: string) => new TextEncoder().encode(value);
const concat = (...parts: Bytes[]): Bytes => new Uint8Array(Buffer.concat(parts));
const hash = (value: Bytes | string): Bytes => keccak(typeof value === 'string' ? utf8(value) : value);
export const toHex = (bytes: Bytes) => `0x${Buffer.from(bytes).toString('hex')}`;
export function fromHex(value: string): Bytes {
    if (!/^0x([0-9a-f]{2})*$/i.test(value)) throw new Error('Invalid hex');
    return new Uint8Array(Buffer.from(value.slice(2), 'hex'));
}

/** Write an address with the capital letters that protect it against typing mistakes (EIP-55). */
function checksum(hex: string) {
    const digest = toHex(hash(hex)).slice(2);
    return `0x${hex.replace(/./g, (c, i) => (parseInt(digest[i], 16) > 7 ? c.toUpperCase() : c))}`;
}
/** Read an address that a person, a website or an agent supplied. Mixed capitals have to match the checksum. */
export function parseAddress(value: unknown): string {
    if (typeof value !== 'string' || !/^0x[0-9a-f]{40}$/i.test(value)) throw new Error('This is not a valid address.');
    const hex = value.slice(2);
    const address = checksum(hex.toLowerCase());
    const plain = hex === hex.toLowerCase() || hex === hex.toUpperCase();
    if (!plain && value !== address) throw new Error('This address has a typing mistake.');
    return address;
}
export const isAddress = (value: unknown) => {
    try {
        return Boolean(parseAddress(value));
    } catch {
        return false;
    }
};

/** The standard path, so that the same recovery phrase shows the same accounts in other wallets. */
export function deriveEvmAccount(seedHex: string, index: number): EvmAccount {
    const seed = new Uint8Array(Buffer.from(seedHex, 'hex'));
    if (seed.length !== 64) throw new Error('The recovery phrase is not ready.');
    const { privateKey } = HDKey.fromMasterSeed(seed).derive(`m/44'/60'/0'/0/${index}`);
    if (!privateKey) throw new Error('This account cannot be derived.');
    const point = secp256k1.getPublicKey(privateKey, false).slice(1);
    return { address: checksum(toHex(hash(point).slice(-20)).slice(2)), privateKey };
}

function signHash(digest: Bytes, key: Bytes) {
    const signature = secp256k1.sign(digest, key, { prehash: false, format: 'recovered' });
    return { parity: signature[0], r: signature.slice(1, 33), s: signature.slice(33, 65) };
}

/** Sign a text that the owner can read, as other wallets do it (EIP-191). */
export function signText(text: string, key: Bytes) {
    const body = utf8(text);
    const { r, s, parity } = signHash(hash(concat(utf8(`\x19Ethereum Signed Message:\n${body.length}`), body)), key);
    return toHex(concat(r, s, new Uint8Array([27 + parity])));
}
/** The full public key. Every signature of the account reveals it. */
export const publicKeyOf = (key: Bytes) => toHex(secp256k1.getPublicKey(key, false));

/** A 32 byte word, as contracts and typed data use it. */
function word(value: bigint | string): Bytes {
    const number = BigInt(value);
    if (number < 0n || number >= 2n ** 256n) throw new Error('Number out of range');
    return fromHex(`0x${number.toString(16).padStart(64, '0')}`);
}

export type TokenDomain = { name: string; version: string; chainId: number; contract: string };
/** Permission to move one exact amount to one recipient within a time window (EIP-3009). Numbers are decimal strings. */
export type Authorization = {
    from: string;
    to: string;
    value: string;
    validAfter: string;
    validBefore: string;
    nonce: string;
};
export function signAuthorization(domain: TokenDomain, message: Authorization, key: Bytes) {
    if (fromHex(message.nonce).length !== 32) throw new Error('Invalid nonce');
    const separator = hash(
        concat(
            hash('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
            hash(domain.name),
            hash(domain.version),
            word(BigInt(domain.chainId)),
            word(parseAddress(domain.contract))
        )
    );
    const struct = hash(
        concat(
            hash(
                'TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)'
            ),
            word(parseAddress(message.from)),
            word(parseAddress(message.to)),
            word(message.value),
            word(message.validAfter),
            word(message.validBefore),
            fromHex(message.nonce)
        )
    );
    const { r, s, parity } = signHash(hash(concat(new Uint8Array([0x19, 1]), separator, struct)), key);
    return toHex(concat(r, s, new Uint8Array([27 + parity])));
}

type Rlp = Bytes | Rlp[];
const minimal = (value: bigint): Bytes => {
    if (value === 0n) return new Uint8Array();
    const hex = value.toString(16);
    return fromHex(`0x${hex.length % 2 ? '0' : ''}${hex}`);
};
const strip = (value: Bytes) => minimal(BigInt(toHex(value)));
function rlp(value: Rlp): Bytes {
    const prefix = (length: number, offset: number) => {
        if (length < 56) return new Uint8Array([offset + length]);
        const size = minimal(BigInt(length));
        return concat(new Uint8Array([offset + 55 + size.length]), size);
    };
    if (Array.isArray(value)) {
        const body = concat(...value.map(rlp));
        return concat(prefix(body.length, 0xc0), body);
    }
    return value.length === 1 && value[0] < 0x80 ? value : concat(prefix(value.length, 0x80), value);
}

export type EvmTransaction = {
    chainId: number;
    nonce: number;
    maxPriorityFeePerGas: bigint;
    maxFeePerGas: bigint;
    gas: bigint;
    to: string;
    value: bigint;
    data: string;
};
/** Sign a transaction with the fee fields of EIP-1559. Returns what is sent, and the hash under which it is found. */
export function signTransaction(tx: EvmTransaction, key: Bytes) {
    const fields: Rlp[] = [
        minimal(BigInt(tx.chainId)),
        minimal(BigInt(tx.nonce)),
        minimal(tx.maxPriorityFeePerGas),
        minimal(tx.maxFeePerGas),
        minimal(tx.gas),
        fromHex(parseAddress(tx.to)),
        minimal(tx.value),
        fromHex(tx.data),
        [],
    ];
    const type = new Uint8Array([2]);
    const { r, s, parity } = signHash(hash(concat(type, rlp(fields))), key);
    const raw = concat(type, rlp([...fields, minimal(BigInt(parity)), strip(r), strip(s)]));
    return { raw: toHex(raw), hash: toHex(hash(raw)) };
}

/** Call data for a contract function whose arguments are all single words. */
export const encodeCall = (signature: string, ...args: (bigint | string)[]) =>
    toHex(concat(hash(signature).slice(0, 4), ...args.map(word)));
