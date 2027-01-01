/**
 * @jest-environment node
 */
import {
    deriveEvmAccount,
    isAddress,
    parseAddress,
    publicKeyOf,
    signAuthorization,
    signText,
    signTransaction,
} from '../src/shared/evm/signing';
// Made with viem, an independent library, from the public test phrase "test test … junk".
import vectors from './evmVectors.json';

const account = (index: number) => deriveEvmAccount(vectors.seed, index);

test('the same recovery phrase gives the same accounts as in other wallets', () => {
    Object.entries(vectors.addresses).forEach(([index, address]) =>
        expect(account(Number(index)).address).toBe(address)
    );
    expect(() => deriveEvmAccount('', 0)).toThrow('not ready');
});

test('transactions are signed exactly like in viem', () => {
    vectors.transactions.forEach(({ from, tx, raw, hash }) => {
        const signed = signTransaction(
            {
                ...tx,
                maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
                maxFeePerGas: BigInt(tx.maxFeePerGas),
                gas: BigInt(tx.gas),
                value: BigInt(tx.value),
            },
            account(from).privateKey
        );
        expect(signed).toEqual({ raw, hash });
    });
});

test('USDC permissions are signed exactly like in viem', () => {
    vectors.authorizations.forEach(({ from, domain, message, signature }) =>
        expect(signAuthorization(domain, message, account(from).privateKey)).toBe(signature)
    );
});

test('readable texts are signed exactly like in viem', () => {
    vectors.texts.forEach(({ from, text, signature }) =>
        expect(signText(text, account(from).privateKey)).toBe(signature)
    );
    expect(publicKeyOf(account(0).privateKey)).toBe(vectors.publicKeys[0]);
    expect(publicKeyOf(account(1).privateKey)).toBe(vectors.publicKeys[1]);
});

test('an address with a typing mistake is refused', () => {
    const good = vectors.addresses[0];
    expect(parseAddress(good.toLowerCase())).toBe(good);
    expect(parseAddress(good)).toBe(good);
    // One letter in the wrong case, a wrong digit, too short, a Concordium address, and not a text.
    const wrong = [
        good.replace('F', 'f'),
        good.replace('9', '8'),
        good.slice(0, -1),
        '4inf4g36xDEQmjxDbbkqeHD2HNg9v7dohXUDH5S9en4Th53kxm',
        undefined,
    ];
    wrong.forEach((value) => expect(isAddress(value)).toBe(false));
});
