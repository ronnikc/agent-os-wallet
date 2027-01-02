/* eslint-disable import/extensions, no-bitwise */
import { Buffer } from 'buffer/';
import { ed25519 } from '@noble/curves/ed25519.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';

/** Keys, addresses and transactions of Solana. No network access. */
export type SolanaAccount = { address: string; privateKey: Uint8Array };
type Bytes = Uint8Array;

const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const utf8 = (value: string) => new TextEncoder().encode(value);
const concat = (...parts: (Bytes | number[])[]): Bytes =>
    new Uint8Array(Buffer.concat(parts.map((p) => Uint8Array.from(p))));
const hexOf = (bytes: Bytes) => Buffer.from(bytes).toString('hex');

export function toBase58(bytes: Bytes) {
    let n = bytes.length ? BigInt(`0x${hexOf(bytes)}`) : 0n;
    let text = '';
    for (; n > 0n; n /= 58n) text = alphabet[Number(n % 58n)] + text;
    const zeros = bytes.findIndex((b) => b !== 0);
    return '1'.repeat(zeros < 0 ? bytes.length : zeros) + text;
}
/** Read exactly `length` bytes. */
export function fromBase58(text: unknown, length = 32): Bytes {
    if (typeof text !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{1,100}$/.test(text))
        throw new Error('This is not a valid address.');
    const n = [...text].reduce((sum, c) => sum * 58n + BigInt(alphabet.indexOf(c)), 0n);
    const hex = n.toString(16).padStart(length * 2, '0');
    const bytes = new Uint8Array(Buffer.from(hex, 'hex'));
    // Every value has one spelling, so a wrong number of leading ones is refused as well.
    if (hex.length !== length * 2 || toBase58(bytes) !== text) throw new Error('This is not a valid address.');
    return bytes;
}
/** An address has no check digits. Callers also ask the chain whether it can receive. */
export const parseSolanaAddress = (value: unknown) => toBase58(fromBase58(value));
export function isSolanaAddress(value: unknown) {
    try {
        return Boolean(parseSolanaAddress(value));
    } catch {
        return false;
    }
}
/** Whether an address can belong to a key. Others belong to programs. */
export function isKeyAddress(address: string) {
    try {
        return Boolean(ed25519.Point.fromBytes(fromBase58(address), true));
    } catch {
        return false;
    }
}

/** The path of Phantom and other wallets, so that the same recovery phrase shows the same accounts there (SLIP-0010). */
export function deriveSolanaAccount(seedHex: string, index: number): SolanaAccount {
    const seed = new Uint8Array(Buffer.from(seedHex, 'hex'));
    if (seed.length !== 64) throw new Error('The recovery phrase is not ready.');
    const node = [44, 501, index, 0].reduce((parent, step) => {
        const number = Buffer.alloc(4);
        number.writeUInt32BE(step + 2 ** 31, 0);
        return hmac(sha512, parent.slice(32), concat([0], parent.slice(0, 32), number));
    }, hmac(sha512, utf8('ed25519 seed'), seed));
    const privateKey = node.slice(0, 32);
    return { address: toBase58(ed25519.getPublicKey(privateKey)), privateKey };
}
export const signSolanaText = (text: string, key: Bytes) => `0x${hexOf(ed25519.sign(utf8(text), key))}`;
export const solanaPublicKey = (address: string) => hexOf(fromBase58(address));

export const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
/** The newer program for tokens, which some of them use. */
export const newTokenProgram = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const metadataProgram = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
const associatedProgram = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const systemProgram = '11111111111111111111111111111111';
const budgetProgram = 'ComputeBudget111111111111111111111111111111';
const memoProgram = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

/** An address that belongs to a program, and that no key can sign for. */
function programAddress(program: string, ...seeds: Bytes[]) {
    for (let bump = 255; bump >= 0; bump -= 1) {
        const end = [[bump], fromBase58(program), utf8('ProgramDerivedAddress')];
        const address = toBase58(sha256(concat(...seeds, ...end)));
        if (!isKeyAddress(address)) return address;
    }
    throw new Error('This account does not exist.');
}
/** The one standard account that holds a token for an owner. */
export const tokenAccountOf = (owner: string, mint: string, program = tokenProgram) =>
    programAddress(associatedProgram, fromBase58(owner), fromBase58(program), fromBase58(mint));
/** Where most tokens keep their name. */
export const metadataOf = (mint: string) =>
    programAddress(metadataProgram, utf8('metadata'), fromBase58(metadataProgram), fromBase58(mint));

function littleEndian(value: bigint, size: number) {
    if (value < 0n || value >= 1n << BigInt(size * 8)) throw new Error('Number out of range');
    return Array.from({ length: size }, (_, i) => Number((value >> BigInt(8 * i)) & 255n));
}
function compact(value: number): number[] {
    return value < 128 ? [value] : [(value & 127) | 128, ...compact(value >> 7)];
}

type Instruction = {
    program: string;
    accounts: { address: string; signer?: boolean; writable?: boolean }[];
    data: Bytes;
};
/** A message of version 0 without address tables, so that every account in it is visible. */
function compile(feePayer: string, blockhash: string, instructions: Instruction[]): Bytes {
    const keys = new Map([[feePayer, { signer: true, writable: true }]]);
    const add = (address: string, signer = false, writable = false) => {
        const known = keys.get(address) ?? { signer: false, writable: false };
        keys.set(address, { signer: known.signer || signer, writable: known.writable || writable });
    };
    instructions.forEach(({ program, accounts }) => {
        add(program);
        accounts.forEach((a) => add(a.address, a.signer, a.writable));
    });
    const pick = (signer: boolean, writable: boolean) =>
        [...keys].filter(([, k]) => k.signer === signer && k.writable === writable).map(([address]) => address);
    const [readSigners, readOthers] = [pick(true, false), pick(false, false)];
    const order = [...pick(true, true), ...readSigners, ...pick(false, true), ...readOthers];
    const signers = [...keys.values()].filter((k) => k.signer).length;
    return concat(
        [128, signers, readSigners.length, readOthers.length],
        compact(order.length),
        ...order.map((address) => fromBase58(address)),
        fromBase58(blockhash),
        compact(instructions.length),
        ...instructions.flatMap(({ program, accounts, data }) => [
            [order.indexOf(program)],
            compact(accounts.length),
            accounts.map((a) => order.indexOf(a.address)),
            compact(data.length),
            data,
        ]),
        [0]
    );
}

export type SolanaTransfer = {
    /** Who pays the network fee: the sender, or the service that collects an x402 payment. */
    feePayer: string;
    from: string;
    to: string;
    mint: string;
    /** The program of the token, if it is not the usual one. */
    program?: string;
    amount: bigint;
    decimals: number;
    blockhash: string;
    memo?: string;
    /** Open the token account of the recipient. The fee payer pays for it. */
    open?: boolean;
    /** A second payment of the same sender. */
    also?: { to: string; amount: bigint };
    /** Limits for computing, which set the part of the fee above the basic fee. */
    units: number;
    microLamportsPerUnit: bigint;
};
const budget = (units: number, microLamportsPerUnit: bigint): Instruction[] => [
    { program: budgetProgram, accounts: [], data: concat([2], littleEndian(BigInt(units), 4)) },
    { program: budgetProgram, accounts: [], data: concat([3], littleEndian(microLamportsPerUnit, 8)) },
];
type TokenTransfer = Pick<SolanaTransfer, 'from' | 'to' | 'mint' | 'program' | 'amount' | 'decimals'>;
const transfer = (t: TokenTransfer): Instruction => ({
    program: t.program ?? tokenProgram,
    accounts: [
        { address: tokenAccountOf(t.from, t.mint, t.program), writable: true },
        { address: t.mint },
        { address: tokenAccountOf(t.to, t.mint, t.program), writable: true },
        { address: t.from, signer: true },
    ],
    data: concat([12], littleEndian(t.amount, 8), [t.decimals]),
});
/** One exact transfer between two standard token accounts, and nothing else that could move money but `also`. */
export function transferMessage(t: SolanaTransfer): Bytes {
    const open: Instruction = {
        program: associatedProgram,
        accounts: [
            { address: t.feePayer, signer: true, writable: true },
            { address: tokenAccountOf(t.to, t.mint, t.program), writable: true },
            { address: t.to },
            { address: t.mint },
            { address: systemProgram },
            { address: t.program ?? tokenProgram },
        ],
        data: new Uint8Array([1]),
    };
    return compile(t.feePayer, t.blockhash, [
        ...budget(t.units, t.microLamportsPerUnit),
        ...(t.open ? [open] : []),
        transfer(t),
        ...(t.also ? [transfer({ ...t, ...t.also })] : []),
        ...(t.memo ? [{ program: memoProgram, accounts: [], data: utf8(t.memo) }] : []),
    ]);
}

// Circle's programs are the same on both networks: https://developers.circle.com/cctp/references/solana-programs
const messengerProgram = 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe';
const transmitterProgram = 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC';
export type SolanaBurn = {
    from: string;
    mint: string;
    decimals: number;
    blockhash: string;
    units: number;
    microLamportsPerUnit: bigint;
    /** What Circle takes from this account, to issue it on the other network. */
    amount: bigint;
    /** The most that Circle keeps of it. */
    maxFee: bigint;
    /** Circle's number for the other network. */
    domain: number;
    /** The account on the other network, as 32 bytes. */
    recipient: Bytes;
    finality: number;
    hook: Bytes;
    /** A new account that keeps the message for Circle. It signs once. */
    event: string;
    /** The fee of this wallet. It is paid in the same transaction, so never without the rest. */
    fee?: { to: string; amount: bigint };
};
/** Hand USDC to Circle, who issues it on another network. */
export function burnMessage(t: SolanaBurn): Bytes {
    if (t.recipient.length !== 32) throw new Error('This is not a valid address.');
    const of = (program: string, name: string, ...seeds: Bytes[]) => ({
        address: programAddress(program, utf8(name), ...seeds),
    });
    const mint = fromBase58(t.mint);
    const burn: Instruction = {
        program: messengerProgram,
        accounts: [
            { address: t.from, signer: true },
            { address: t.from, signer: true, writable: true },
            of(messengerProgram, 'sender_authority'),
            { address: tokenAccountOf(t.from, t.mint), writable: true },
            of(messengerProgram, 'denylist_account', fromBase58(t.from)),
            { ...of(transmitterProgram, 'message_transmitter'), writable: true },
            of(messengerProgram, 'token_messenger'),
            of(messengerProgram, 'remote_token_messenger', utf8(String(t.domain))),
            of(messengerProgram, 'token_minter'),
            { ...of(messengerProgram, 'local_token', mint), writable: true },
            { address: t.mint, writable: true },
            { address: t.event, signer: true, writable: true },
            { address: transmitterProgram },
            { address: messengerProgram },
            { address: tokenProgram },
            { address: systemProgram },
            of(messengerProgram, '__event_authority'),
            { address: messengerProgram },
        ],
        data: concat(
            // deposit_for_burn_with_hook
            [111, 245, 62, 131, 204, 108, 223, 155],
            littleEndian(t.amount, 8),
            littleEndian(BigInt(t.domain), 4),
            t.recipient,
            // Anyone may deliver it. The recipient is fixed.
            new Uint8Array(32),
            littleEndian(t.maxFee, 8),
            littleEndian(BigInt(t.finality), 4),
            littleEndian(BigInt(t.hook.length), 4),
            t.hook
        ),
    };
    return compile(t.from, t.blockhash, [
        ...budget(t.units, t.microLamportsPerUnit),
        burn,
        ...(t.fee ? [transfer({ ...t, ...t.fee })] : []),
    ]);
}
/** A key that is used once and then forgotten. */
export function newSolanaAccount(): SolanaAccount {
    const privateKey = ed25519.utils.randomSecretKey();
    return { address: toBase58(ed25519.getPublicKey(privateKey)), privateKey };
}

/** Sign a message. If another account pays the fee, its signature stays open as 64 zero bytes. */
export function signMessage(message: Bytes, { address, privateKey }: SolanaAccount, second?: SolanaAccount) {
    const signers = Array.from({ length: message[1] }, (_, i) => toBase58(message.slice(5 + 32 * i, 37 + 32 * i)));
    if (message[0] !== 128 || message[4] > 127 || !signers.includes(address) || signers.length > 2)
        throw new Error('This account cannot sign this transaction.');
    const signature = ed25519.sign(message, privateKey);
    const raw = concat(
        [signers.length],
        ...signers.map((s) => {
            if (s === address) return signature;
            return s === second?.address ? ed25519.sign(message, second.privateKey) : new Uint8Array(64);
        }),
        message
    );
    return { raw: Buffer.from(raw).toString('base64'), signature: toBase58(signature) };
}
/** The message inside a transaction, whoever signed it. Its hash is the same before and after the fee payer signs. */
export function messageOf(raw: string): Bytes {
    const bytes = new Uint8Array(Buffer.from(raw, 'base64'));
    if (!bytes.length || bytes[0] > 127 || bytes.length < 1 + 64 * bytes[0] + 5) throw new Error('Unreadable answer.');
    return bytes.slice(1 + 64 * bytes[0]);
}
export const messageHash = (message: Bytes) => hexOf(sha256(message));
export const blockhashOf = (message: Bytes) => toBase58(message.slice(5 + 32 * message[4], 37 + 32 * message[4]));
