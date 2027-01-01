/**
 * @jest-environment node
 */
import { createHash, webcrypto } from 'crypto';
import { addProof, deriveKey, readProof } from '../src/popup/popupX/pages/AgentWallet/postQuantum';

if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });

const seed = 'ab'.repeat(64);
const account = '4inf4g36xDEQmjxDbbkqeHD2HNg9v7dohXUDH5S9en4Th53kxm';
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const card = { did: 'did:ccd:testnet:agent-1', name: 'Agent', owner: `did:ccd:testnet:${account}` };
const signed = async () =>
    JSON.stringify(await addProof(card, await deriveKey(seed, account), async (m) => `owner signed ${m.length}`));

test('the key follows from the recovery phrase and the account', async () => {
    const key = await deriveKey(seed, account);
    // Must never change, otherwise a restored wallet has another key. Checked with OpenSSL 3.5 as well.
    expect(hash(key.publicKey)).toBe('8de1506f167577abb6d79aa698c8cfb10e474d5291de021252e334f2a9b02d10');
    expect(hash((await deriveKey(seed, `${account}x`)).publicKey)).not.toBe(hash(key.publicKey));
    expect(hash((await deriveKey('ac'.repeat(64), account)).publicKey)).not.toBe(hash(key.publicKey));
    await expect(deriveKey('', account)).rejects.toThrow('not ready');
});

test('the proof covers every field of the card and the key', async () => {
    const json = await signed();
    const proof = await readProof(json);
    expect(proof?.ownerSignature).toBe(`owner signed ${proof?.message.length}`);
    const { proof: stored, ...rest } = JSON.parse(json);
    expect(rest).toEqual(card);
    expect(stored.signatures[1].keySha256).toBe(hash(Buffer.from(stored.signatures[1].publicKey, 'base64')));
    expect(proof?.message).toContain(stored.signatures[1].keySha256);

    expect(await readProof(JSON.stringify({ ...rest, name: 'Other', proof: stored }))).toBeUndefined();
    expect(await readProof(JSON.stringify({ ...rest, extra: 1, proof: stored }))).toBeUndefined();
    expect(await readProof(JSON.stringify(card))).toBeUndefined();
    expect(await readProof(JSON.stringify({ ...rest, proof: { ...stored, version: 2 } }))).toBeUndefined();
    // The signature of another key does not fit.
    const other = await deriveKey('ac'.repeat(64), account);
    const replaced = [
        stored.signatures[0],
        { ...stored.signatures[1], publicKey: Buffer.from(other.publicKey).toString('base64') },
    ];
    expect(await readProof(JSON.stringify({ ...rest, proof: { ...stored, signatures: replaced } }))).toBeUndefined();
});
