/**
 * @jest-environment node
 */
import {
    deriveNearAccount,
    isNearAddress,
    keyOfAccount,
    readDelegate,
    signDelegate,
    signNearTransaction,
    transferCall,
} from '../src/shared/near/wire';
// Made with near-seed-phrase and @near-js/transactions from the public test phrase "abandon abandon … about".
import vectors from './nearVectors.json';

const { contract } = vectors;
const [owner, agent] = [0, 1].map((index) => deriveNearAccount(vectors.seed, index));
const call = transferCall('shop.testnet', 10000n, 30n * 10n ** 12n);

test('the same recovery phrase gives the same accounts as in other wallets', () => {
    expect([owner.address, agent.address]).toEqual(vectors.accounts);
    expect(keyOfAccount(owner.address)).toMatch(/^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$/);
    expect(() => deriveNearAccount('', 0)).toThrow('not ready');
});

test('transactions and permissions are signed exactly like with the library of NEAR', () => {
    const transaction = { from: owner.address, to: contract, nonce: 7, blockHash: vectors.blockHash, actions: [call] };
    expect(signNearTransaction(transaction, owner)).toEqual(vectors.transaction);
    expect(() => signNearTransaction(transaction, agent)).toThrow('cannot sign');
    const { raw, hash, nonce, lastBlock } = vectors.delegate;
    const permission = { from: owner.address, contract, call, nonce, lastBlock };
    expect(signDelegate(permission, owner)).toEqual({ raw, hash });
    expect(readDelegate(raw)).toEqual({ hash, nonce, lastBlock });
    expect(() => signDelegate(permission, agent)).toThrow('cannot sign');
    expect(() => readDelegate(raw.slice(0, 100))).toThrow('Unreadable');
});

test('every part of a permission changes what is signed', () => {
    const permission = { from: owner.address, contract, call, nonce: 5, lastBlock: 9 };
    const hashes = [
        {},
        { contract: 'other.testnet' },
        { call: transferCall('shop.testnet', 10001n, call.gas) },
        { call: transferCall('shop2.testnet', 10000n, call.gas) },
        { nonce: 6 },
        { lastBlock: 10 },
    ].map((change) => signDelegate({ ...permission, ...change }, owner).hash);
    expect(new Set(hashes).size).toBe(hashes.length);
});

test('only accounts that cannot be mistaken for other networks are taken', () => {
    [owner.address, 'shop.near', 'a-b_c.shop.testnet', 'x.y'].forEach((a) => expect(isNearAddress(a)).toBe(true));
    [
        '',
        'near',
        'Shop.near',
        'shop..near',
        '.near',
        'shop.near.',
        'a--b.near',
        ' shop.near',
        '0xabc.near',
        '0x8d1073a0b5cf1e35Fed57eDf40e758e326BD2271',
        owner.address.slice(1),
        owner.address.toUpperCase(),
        `${'a'.repeat(60)}.near`,
        vectors.blockHash,
        5,
        undefined,
    ].forEach((a) => expect(isNearAddress(a)).toBe(false));
});
