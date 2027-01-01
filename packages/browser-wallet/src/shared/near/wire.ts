/* eslint-disable import/extensions */
import { Buffer } from 'buffer/';
import { ed25519 } from '@noble/curves/ed25519.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { fromBase58, toBase58 } from '@shared/solana/wire';

/** Keys, accounts and transactions of NEAR. No network access. */
export type NearAccount = { address: string; privateKey: Uint8Array };
type Bytes = Uint8Array;

const utf8 = (value: string) => new TextEncoder().encode(value);
const hexOf = (bytes: Bytes) => Buffer.from(bytes).toString('hex');
const fromHex = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const concat = (...parts: (Bytes | number[])[]): Bytes =>
    new Uint8Array(Buffer.concat(parts.map((p) => Uint8Array.from(p))));

/** An account that is named after its public key. */
export const isKeyAccount = (value: unknown): value is string =>
    typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
/**
 * An account on NEAR: a public key, or a name like shop.near. Names without a dot and the accounts that start with 0x
 * also exist, but they look like addresses of other networks. So the wallet does not pay them.
 */
export function parseNearAddress(value: unknown): string {
    if (isKeyAccount(value)) return value;
    if (
        typeof value !== 'string' ||
        value.length > 64 ||
        value.startsWith('0x') ||
        !/^(?:[a-z0-9]+(?:[-_][a-z0-9]+)*\.)+[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(value)
    )
        throw new Error('This is not a valid address.');
    return value;
}
export function isNearAddress(value: unknown) {
    try {
        return Boolean(parseNearAddress(value));
    } catch {
        return false;
    }
}

/** The path of other NEAR wallets, so that the same recovery phrase shows the same accounts there (SLIP-0010). */
export function deriveNearAccount(seedHex: string, index: number): NearAccount {
    const seed = fromHex(seedHex);
    if (seed.length !== 64) throw new Error('The recovery phrase is not ready.');
    const node = [44, 397, index].reduce((parent, step) => {
        const number = Buffer.alloc(4);
        number.writeUInt32BE(step + 2 ** 31, 0);
        return hmac(sha512, parent.slice(32), concat([0], parent.slice(0, 32), number));
    }, hmac(sha512, utf8('ed25519 seed'), seed));
    const privateKey = node.slice(0, 32);
    return { address: hexOf(ed25519.getPublicKey(privateKey)), privateKey };
}
/** The public key of an account that is named after it, as servers of NEAR write it. */
export const keyOfAccount = (address: string) => `ed25519:${toBase58(fromHex(address))}`;

// Borsh, the encoding of NEAR.
function littleEndian(value: bigint, size: number) {
    if (value < 0n || value >= 256n ** BigInt(size)) throw new Error('Number out of range');
    return Array.from({ length: size }, (_, i) => Number((value / 256n ** BigInt(i)) % 256n));
}
const sized = (bytes: Bytes) => concat(littleEndian(BigInt(bytes.length), 4), bytes);
const text = (value: string) => sized(utf8(value));

export type NearCall = { method: string; args: Record<string, unknown>; gas: bigint; deposit: bigint };
export type NearAction = NearCall | { transfer: bigint };
const encodeAction = (action: NearAction) =>
    'transfer' in action
        ? concat([3], littleEndian(action.transfer, 16))
        : concat(
              [2],
              text(action.method),
              text(JSON.stringify(action.args)),
              littleEndian(action.gas, 8),
              littleEndian(action.deposit, 16)
          );
const list = (actions: NearAction[]) => concat(littleEndian(BigInt(actions.length), 4), ...actions.map(encodeAction));
const publicKey = (address: string) => concat([0], fromHex(address));
function signHash(hash: Bytes, address: string, { privateKey }: NearAccount) {
    if (hexOf(ed25519.getPublicKey(privateKey)) !== address)
        throw new Error('This account cannot sign this transaction.');
    return concat([0], ed25519.sign(hash, privateKey));
}

export type NearTransaction = { from: string; to: string; nonce: number; blockHash: string; actions: NearAction[] };
/** A transaction that the sender sends and pays for. */
export function signNearTransaction(t: NearTransaction, account: NearAccount) {
    const message = concat(
        text(t.from),
        publicKey(t.from),
        littleEndian(BigInt(t.nonce), 8),
        text(t.to),
        fromBase58(t.blockHash),
        list(t.actions)
    );
    const hash = sha256(message);
    return {
        hash: toBase58(hash),
        raw: Buffer.from(concat(message, signHash(hash, t.from, account))).toString('base64'),
    };
}

/** The one call that pays USDC. The network demands the smallest possible deposit for it. */
export const transferCall = (to: string, amount: bigint, gas: bigint): NearCall => ({
    method: 'ft_transfer',
    args: { receiver_id: to, amount: amount.toString() },
    gas,
    deposit: 1n,
});
export type NearDelegate = {
    from: string;
    contract: string;
    call: NearCall;
    nonce: number;
    /** No block after this one can use the permission. */
    lastBlock: number;
};
// Nothing else that a key of NEAR signs starts with these bytes (NEP-366 and NEP-461).
const delegatePrefix = littleEndian(2n ** 30n + 366n, 4);
/** A permission for one call, which somebody else sends and pays for. */
export function signDelegate(d: NearDelegate, account: NearAccount) {
    const message = concat(
        text(d.from),
        text(d.contract),
        list([d.call]),
        littleEndian(BigInt(d.nonce), 8),
        littleEndian(BigInt(d.lastBlock), 8),
        publicKey(d.from)
    );
    const hash = sha256(concat(delegatePrefix, message));
    return {
        hash: hexOf(hash),
        raw: Buffer.from(concat(message, signHash(hash, d.from, account))).toString('base64'),
    };
}
/** The hash, number and last block of a signed permission. */
export function readDelegate(raw: string) {
    const bytes = new Uint8Array(Buffer.from(raw, 'base64'));
    // At the end: number, last block, public key and signature.
    const end = bytes.length - 65;
    if (end < 49) throw new Error('Unreadable answer.');
    const number = (from: number) => Number(`0x${hexOf(bytes.slice(from, from + 8).reverse())}`);
    return {
        hash: hexOf(sha256(concat(delegatePrefix, bytes.slice(0, end)))),
        nonce: number(end - 49),
        lastBlock: number(end - 41),
    };
}
