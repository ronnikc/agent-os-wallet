import { Buffer } from 'buffer/';
// eslint-disable-next-line import/extensions
import { ml_dsa65 as mlDsa } from '@noble/post-quantum/ml-dsa.js';

/**
 * A second signature on the Agent Card, with a type of key that a quantum computer is not expected to break.
 * It records publicly which new key belongs to the owner. Payments and the account still use the keys of the chain.
 */
const algorithm = 'ML-DSA-65';
const text = (value: string) => new TextEncoder().encode(value);
const sha256 = async (bytes: Uint8Array) => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');

/** The same recovery phrase always gives the same key. Each account has its own, so a key never links two accounts. */
export async function deriveKey(seedHex: string, account: string) {
    const seed = Buffer.from(seedHex, 'hex');
    if (seed.length !== 64) throw new Error('The recovery phrase is not ready. Try again in a moment.');
    const base = await crypto.subtle.importKey('raw', seed, 'HKDF', false, ['deriveBits']);
    const info = text(`${algorithm}:${account}`);
    const bits = await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: text('agent-os-wallet:1'), info },
        base,
        256
    );
    return mlDsa.keygen(new Uint8Array(bits));
}

type Card = { did: string; owner: string };
type Signature = { type: string; signature: string; publicKey?: string; keySha256?: string };
type Proof = { version: number; signatures: Signature[] };

/** Both keys sign this text. It covers the whole card without its proof, and names the new key. */
const statement = async (card: Card, keySha256: string) =>
    [
        'Agent OS Agent Card proof 1',
        `DID: ${card.did}`,
        `Owner: ${card.owner}`,
        `${algorithm} key SHA-256: ${keySha256}`,
        `Card SHA-256: ${await sha256(text(JSON.stringify(card)))}`,
    ].join('\n');

/** Add the proof as the last field. `signAsOwner` signs a text with the Concordium account. */
export async function addProof<T extends Card>(
    card: T,
    key: Awaited<ReturnType<typeof deriveKey>>,
    signAsOwner: (message: string) => Promise<string>
): Promise<T & { proof: Proof }> {
    const keySha256 = await sha256(key.publicKey);
    const message = await statement(card, keySha256);
    const signatures = [
        { type: 'concordium-account', signature: await signAsOwner(message) },
        {
            type: algorithm,
            publicKey: Buffer.from(key.publicKey).toString('base64'),
            keySha256,
            signature: Buffer.from(mlDsa.sign(text(message), key.secretKey)).toString('base64'),
        },
    ];
    return { ...card, proof: { version: 1, signatures } };
}

/** Check the new signature of a card. Returns the text that the Concordium account must have signed as well. */
export async function readProof(json: string): Promise<{ message: string; ownerSignature: string } | undefined> {
    const { proof, ...card } = JSON.parse(json) as Card & { proof?: Proof };
    const find = (type: string) => proof?.signatures.find((s) => s.type === type);
    const [owner, next] = [find('concordium-account'), find(algorithm)];
    if (proof?.version !== 1 || !owner || !next?.publicKey) return undefined;
    const publicKey = new Uint8Array(Buffer.from(next.publicKey, 'base64'));
    const message = await statement(card, await sha256(publicKey));
    const signature = new Uint8Array(Buffer.from(next.signature, 'base64'));
    try {
        return mlDsa.verify(signature, text(message), publicKey)
            ? { message, ownerSignature: owner.signature }
            : undefined;
    } catch {
        return undefined;
    }
}
