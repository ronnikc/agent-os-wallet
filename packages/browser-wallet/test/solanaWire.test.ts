/**
 * @jest-environment node
 */
import {
    blockhashOf,
    deriveSolanaAccount,
    fromBase58,
    isKeyAddress,
    isSolanaAddress,
    messageOf,
    signMessage,
    toBase58,
    tokenAccountOf,
    transferMessage,
} from '../src/shared/solana/wire';
// Made with @solana/web3.js and @solana/spl-token from the public test phrase "test test … junk".
import vectors from './solanaVectors.json';

const account = (index: number) => deriveSolanaAccount(vectors.seed, index);

test('the same recovery phrase gives the same accounts as in other wallets', () => {
    vectors.accounts.forEach((address, index) => expect(account(index).address).toBe(address));
    vectors.accounts.forEach((address, index) =>
        expect(tokenAccountOf(address, vectors.mint)).toBe(vectors.tokenAccounts[index])
    );
    expect(() => deriveSolanaAccount('', 0)).toThrow('not ready');
});

test('transactions are signed exactly like with the library of Solana', () => {
    vectors.transactions.forEach(({ from, to, feePayer, amount, memo, open, units, price, raw }) => {
        const message = transferMessage({
            feePayer,
            from: vectors.accounts[from],
            to,
            mint: vectors.mint,
            amount: BigInt(amount),
            decimals: 6,
            blockhash: vectors.blockhash,
            memo,
            open,
            units,
            microLamportsPerUnit: BigInt(price),
        });
        expect(signMessage(message, account(from)).raw).toBe(raw);
        expect(messageOf(raw)).toEqual(message);
        expect(blockhashOf(message)).toBe(vectors.blockhash);
        expect(() => signMessage(message, account(5))).toThrow('cannot sign');
    });
});

test('an address has exactly one spelling', () => {
    const [address] = vectors.accounts;
    expect(toBase58(fromBase58(address))).toBe(address);
    expect(isSolanaAddress('11111111111111111111111111111111')).toBe(true);
    [
        `1${address}`,
        address.slice(0, -1),
        `${address}1`,
        ` ${address}`,
        address.replace(/.$/, '0'),
        '',
        null,
        5,
    ].forEach((wrong) => expect(isSolanaAddress(wrong)).toBe(false));
    // The account of another network is never taken for one of Solana.
    expect(isSolanaAddress('3ybJ66spZ2xdWF3avgxQb2meouYa7mpvMWNPmUnczU8FoF8cGB')).toBe(false);
    expect(isKeyAddress(address)).toBe(true);
    expect(isKeyAddress(vectors.tokenAccounts[0])).toBe(false);
});
