import { Buffer } from 'buffer';
import {
    AccountAddress,
    AccountInfo,
    AccountSigner,
    CcdAmount,
    ConcordiumGRPCClient,
    ContractAddress,
    convertEnergyToMicroCcd,
    Energy,
    Parameter,
    ReceiveName,
    ReturnValue,
    Transaction,
    TransactionExpiry,
    verifyAccountSignature,
} from '@concordium/web-sdk';

export interface Registry {
    network: 'mainnet' | 'testnet';
    genesis: string;
    index: bigint;
    subindex: bigint;
    module: string;
    /** The public registry of keys from other chains (CIS-8), which the Agent Registry reads. */
    keys: { index: bigint; module: string };
    nonceEncoding: 'tagged' | 'raw';
    /** Concordium pays the network fees of the owner through this account. Without it the owner pays. */
    sponsor?: string;
    dashboard: string;
}

// Mainnet and Testnet run the same code since the upgrade of November 2026. Read it from a node (GetInstanceInfo) or from
// the contract_info tool of the registry. CCDScan keeps showing the module that the contract was created with.
const registryModule = '0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb';
const keyModule = '4b9feb00e7080d358815f6f1316d515cdbdcb8b960926e0c87ca9ed1c286d9b9';

// A profile is a build-time choice. Never select a parser based on the size of an untrusted response.
export const officialRegistry: Registry = {
    network: 'mainnet',
    genesis: '9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478',
    index: BigInt(10082),
    subindex: BigInt(0),
    module: registryModule,
    keys: { index: BigInt(10081), module: keyModule },
    nonceEncoding: 'tagged',
    sponsor: '3z9dkoTnLi2HEZvjnmKrMec2Gk2NKcEhdi4PugDWzP4GQtZiFa',
    dashboard: 'https://agent-registry.concordium.com/dashboard',
};
// The sponsor service answers for Mainnet only, so on Testnet the owner pays with test CCD.
export const testnetRegistry: Registry = {
    network: 'testnet',
    genesis: '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
    index: BigInt(12802),
    subindex: BigInt(0),
    module: registryModule,
    keys: { index: BigInt(12801), module: keyModule },
    nonceEncoding: 'tagged',
    dashboard: 'https://testnet-agent-registry.concordium.com/dashboard',
};
export const registryOf = (genesis: string) => [officialRegistry, testnetRegistry].find((r) => r.genesis === genesis);

function ensure(valid: unknown): asserts valid {
    if (!valid) throw new Error('The registry response did not match the selected account, network or operation.');
}

function u64(value: bigint) {
    const b = Buffer.alloc(8);
    ensure(value >= BigInt(0) && value <= BigInt('18446744073709551615'));
    new DataView(b.buffer, b.byteOffset, 8).setBigUint64(0, value, true);
    return b;
}
function read64(b: Buffer, offset = 0) {
    return new DataView(b.buffer, b.byteOffset, b.byteLength).getBigUint64(offset, true);
}
function sized(b: Buffer) {
    const n = Buffer.alloc(4);
    n.writeUInt32LE(b.length);
    return Buffer.concat([n, b]);
}

export function publicCard(value: string) {
    const url = new URL(value);
    if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.href.includes('?') ||
        url.href.includes('#') ||
        url.href.length > 4096 ||
        url.hostname === 'localhost' ||
        url.hostname.endsWith('.local') ||
        url.hostname.endsWith('.') ||
        url.hostname.endsWith('.localhost') ||
        !url.hostname.includes('.') ||
        /^[0-9.]+$/.test(url.hostname)
    ) {
        throw new Error('Use a public HTTPS Agent Card URL without credentials, a query or a fragment.');
    }
    return url.href;
}

export function registrationBytes(card?: { url: string; hash?: string }) {
    const uri = card ? Buffer.concat([Buffer.from([1]), sized(Buffer.from(publicCard(card.url)))]) : Buffer.from([0]);
    if (card?.hash !== undefined) ensure(/^[0-9a-f]{64}$/.test(card.hash));
    const digest = card?.hash === undefined ? Buffer.from([0]) : Buffer.from(`01${card.hash}`, 'hex');
    // No external key reference and no initial metadata. The contract sets agentWallet to the owner.
    return Buffer.concat([uri, digest, Buffer.alloc(5)]).toString('hex');
}

export function parseNonce(bytes: Buffer, encoding: Registry['nonceEncoding']) {
    if (encoding === 'tagged') {
        ensure(bytes.length === 9 && bytes[0] === 1);
        return read64(bytes, 1);
    }
    ensure(encoding === 'raw' && bytes.length === 8);
    return read64(bytes);
}

export interface Binding {
    registry: Registry;
    owner: AccountAddress.Type;
    payer: AccountAddress.Type;
    token: bigint;
    nonce: bigint;
    deadline: bigint;
}
export function payerMessage({ registry, owner, payer, token, nonce, deadline }: Binding) {
    ensure(!AccountAddress.isAlias(owner, payer) && /^[0-9a-f]{64}$/.test(registry.genesis));
    // The signed token is a raw u64. The contract parameter below includes the CIS-2 length byte.
    return Buffer.concat([
        Buffer.from('CIS-8004/v1/setAgentWallet'),
        u64(token),
        AccountAddress.toBuffer(owner),
        AccountAddress.toBuffer(payer),
        u64(nonce),
        u64(deadline),
        u64(registry.index),
        u64(registry.subindex),
        Buffer.from(registry.genesis, 'hex'),
    ]);
}

export async function bindingBytes(binding: Binding, payerInfo: AccountInfo, sign: AccountSigner['sign']) {
    ensure(AccountAddress.equals(payerInfo.accountAddress, binding.payer));
    const message = payerMessage(binding);
    const signatures = await sign(Uint8Array.from(message).buffer);
    ensure(await verifyAccountSignature(message, signatures, payerInfo));
    // Contract AccountSignature encodes the Ed25519 scheme tag. It is not a transaction signature.
    const byte = (n: number) => {
        ensure(Number.isInteger(n) && n >= 0 && n <= 255);
        return Buffer.from([n]);
    };
    const encoded = Buffer.concat([
        byte(Object.keys(signatures).length),
        ...Object.entries(signatures).flatMap(([credential, keys]) => [
            byte(Number(credential)),
            byte(Object.keys(keys).length),
            ...Object.entries(keys).flatMap(([index, sig]) => {
                ensure(/^[a-f0-9]{128}$/i.test(sig));
                return [byte(Number(index)), byte(0), Buffer.from(sig, 'hex')];
            }),
        ]),
    ]);
    return Buffer.concat([
        Buffer.from([8]),
        u64(binding.token),
        AccountAddress.toBuffer(binding.payer),
        u64(binding.deadline),
        sized(encoded),
    ]).toString('hex');
}

export type Card = { url: string; hash?: string };
export type Entrypoint =
    | 'CIS-8004.register'
    | 'CIS-8004.setAgentWallet'
    | 'CIS-8004.setExternalReference'
    | 'CIS-8.registerExternalKey'
    | 'CIS-8.revoke'
    | 'CIS-8.ownerOfKey';
const target = (registry: Registry, name: Entrypoint) =>
    name.startsWith('CIS-8.')
        ? { contract: ContractAddress.create(registry.keys.index, registry.subindex), module: registry.keys.module }
        : { contract: ContractAddress.create(registry.index, registry.subindex), module: registry.module };

const tokenBytes = (token: bigint) => Buffer.concat([Buffer.from([8]), u64(token)]);
/** The token ID as explorers write it. */
export const tokenHex = (token: bigint) => u64(token).toString('hex');

/** Check that the selected node serves the pinned contract, and return the block that was checked. */
async function pinned(client: ConcordiumGRPCClient, registry: Registry, name: Entrypoint = 'CIS-8004.register') {
    const { genesisBlock, lastFinalizedBlock } = await client.getConsensusStatus();
    ensure(genesisBlock.toString() === registry.genesis);
    const { contract, module } = target(registry, name);
    const { sourceModule } = await client.getInstanceInfo(contract, lastFinalizedBlock);
    if (sourceModule.toString() !== module)
        throw new Error('The Agent Registry was changed. This version of the wallet does not support it yet.');
    return { contract, block: lastFinalizedBlock };
}

/**
 * Read who owns an Agent ID and which account pays for it, all from one finalized block. Ownership comes from the
 * CIS-2 balance, because the full agent record of the live contract has more fields than the published standard.
 */
export async function finalizedBinding(
    client: ConcordiumGRPCClient,
    registry: Registry,
    token: bigint,
    owner: AccountAddress.Type
) {
    const { contract, block } = await pinned(client, registry);
    async function read(name: string, parameter: Buffer) {
        const r = await client.invokeContract(
            {
                contract,
                parameter: Parameter.fromHexString(parameter.toString('hex')),
                method: ReceiveName.fromString(`CIS-8004.${name}`),
            },
            block
        );
        ensure(r.tag === 'success' && r.returnValue);
        return Buffer.from(ReturnValue.toBuffer(r.returnValue));
    }
    const id = tokenBytes(token);
    const [balance, wallet, nonce] = await Promise.all([
        read(
            'balanceOf',
            Buffer.concat([Buffer.from([1, 0]), id, Buffer.from([0]), Buffer.from(AccountAddress.toBuffer(owner))])
        ),
        read('getAgentWallet', id),
        read('getAgentWalletNonce', id),
    ]);
    // One result, and an amount of 0 or 1 for a non-fungible token.
    ensure(balance.length === 3 && balance[0] === 1 && balance[1] === 0 && balance[2] <= 1);
    ensure((wallet.length === 1 && wallet[0] === 0) || (wallet.length === 33 && wallet[0] === 1));
    return {
        owned: balance[2] === 1,
        payer: wallet[0] ? AccountAddress.fromBuffer(Uint8Array.from(wallet.subarray(1)).buffer).address : undefined,
        nonce: parseNonce(nonce, registry.nonceEncoding),
        block: block.toString(),
    };
}

function contractUpdate(address: ContractAddress.Type, name: Entrypoint, message: string, energy: bigint) {
    ensure(energy > BigInt(0) && energy <= BigInt(100000) && /^(?:[a-f0-9]{2})+$/.test(message));
    return Transaction.updateContract(
        {
            address,
            amount: CcdAmount.fromMicroCcd(BigInt(0)),
            receiveName: ReceiveName.fromString(name),
            message: Parameter.fromHexString(message),
        },
        Energy.create(energy)
    );
}
export const registryUpdate = (profile: Registry, name: Entrypoint, message: string, energy: bigint) =>
    contractUpdate(target(profile, name).contract, name, message, energy);

export function sponsorRequest(
    registry: Registry,
    name: Entrypoint,
    message: string,
    sender: AccountAddress.Type,
    nonce: number
) {
    ensure(Number.isSafeInteger(nonce) && nonce > 0);
    const { index, subindex } = target(registry, name).contract;
    ensure(Number.isSafeInteger(Number(index)) && Number.isSafeInteger(Number(subindex)));
    return {
        genesisHash: registry.genesis,
        sender: sender.address,
        nonce,
        payload: {
            header: { executionEnergyAmount: 30000 },
            payload: {
                type: 'update',
                amount: 0,
                address: { index: Number(index), subindex: Number(subindex) },
                receiveName: name,
                message,
            },
        },
    };
}
export const mintRequest = (registry: Registry, sender: AccountAddress.Type, nonce: number, card?: Card) =>
    sponsorRequest(registry, 'CIS-8004.register', registrationBytes(card), sender, nonce);

export async function checkSponsorship(
    expected: ReturnType<typeof sponsorRequest>,
    response: unknown,
    sponsor: AccountInfo,
    now: Date
) {
    const tx = Transaction.signableFromJSON(response);
    ensure(
        tx.version === 1 &&
            tx.header.sponsor &&
            AccountAddress.equals(tx.header.sponsor.account, sponsor.accountAddress)
    );
    ensure(tx.header.sender.address === expected.sender && tx.header.nonce.value === BigInt(expected.nonce));
    const lifetime = TransactionExpiry.toDate(tx.header.expiry).getTime() - now.getTime();
    ensure(lifetime > 0 && lifetime <= 600000 && tx.header.numSignatures === BigInt(1));
    const { payload } = expected.payload;
    const original = contractUpdate(
        ContractAddress.create(BigInt(payload.address.index), BigInt(payload.address.subindex)),
        payload.receiveName,
        payload.message,
        BigInt(expected.payload.header.executionEnergyAmount)
    );
    const unsigned = { ...tx, signatures: { sender: {} } };
    ensure(
        Transaction.toJSONString(
            original
                .addMetadata({ sender: tx.header.sender, nonce: tx.header.nonce, expiry: tx.header.expiry })
                .addSponsor(sponsor.accountAddress, tx.header.sponsor.numSignatures)
                .build()
        ) === Transaction.toJSONString(unsigned)
    );
    ensure(
        Object.keys(tx.signatures.sender).length === 0 &&
            tx.signatures.sponsor &&
            (await Transaction.verifySignature(tx, tx.signatures.sponsor, sponsor))
    );
    return tx;
}

/** Read the new token ID from the events of a finalized registration. The registry logs mint, details and payer. */
export function registeredToken(events: string[], owner: AccountAddress.Type) {
    const who = Buffer.from(AccountAddress.toBuffer(owner)).toString('hex');
    const registered = events.filter((e) => /^f008[0-9a-f]{16}/.test(e));
    ensure(registered.length === 1 && registered[0].slice(20, 84) === who);
    const id = registered[0].slice(2, 20);
    const only = (prefix: string, start: string) => {
        const found = events.filter((e) => e.startsWith(prefix));
        return found.length === 1 && found[0].startsWith(start);
    };
    // One token goes to the owner, and the contract first lets the owner account pay.
    ensure(only('fe', `fe${id}0100${who}`) && only('f5', `f5${id}01${who}`));
    return read64(Buffer.from(id, 'hex'), 1);
}

const sponsorService = 'https://registry-sponsor-service.concordium.com/sponsor';
async function requestSponsorship(expected: ReturnType<typeof sponsorRequest>, sponsor: AccountInfo) {
    const response = await fetch(sponsorService, {
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(expected),
        signal: AbortSignal.timeout(20000),
    }).catch(() => undefined);
    if (!response?.ok || !response.body)
        throw new Error('The Concordium sponsor service does not answer. Nothing was sent. Try again later.');
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let length = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            length += value.byteLength;
            ensure(length <= 65536);
            chunks.push(Buffer.from(value));
        }
    } finally {
        await reader.cancel();
    }
    return checkSponsorship(expected, JSON.parse(Buffer.concat(chunks).toString('utf8')), sponsor, new Date());
}

/** The owner pays only where nobody sponsors, and never more than this. The largest call uses about 3500. */
const ownerEnergy = BigInt(6000);

/**
 * Prepare one registry call for the owner to sign. On Mainnet the sponsor signs first, and there is no fallback that
 * the owner pays. Only the wallet calls this, never an MCP tool.
 */
export async function prepareCall(
    client: ConcordiumGRPCClient,
    registry: Registry,
    owner: AccountAddress.Type,
    name: Entrypoint,
    message: string
): Promise<Transaction.Signable> {
    const { contract, block } = await pinned(client, registry, name);
    const { nonce, allFinal } = await client.getNextAccountNonce(owner);
    if (!allFinal) throw new Error('Another transaction of the owner account is still open. Try again in a moment.');
    if (registry.sponsor) {
        const sponsor = AccountAddress.fromBase58(registry.sponsor);
        ensure(!AccountAddress.isAlias(owner, sponsor));
        const info = await client.getAccountInfo(sponsor, block);
        ensure(AccountAddress.equals(info.accountAddress, sponsor));
        return requestSponsorship(sponsorRequest(registry, name, message, owner, Number(nonce.value)), info);
    }
    const trial = await client.invokeContract({
        invoker: owner,
        contract,
        method: ReceiveName.fromString(name),
        parameter: Parameter.fromHexString(message),
        energy: Energy.create(ownerEnergy),
    });
    if (trial.tag !== 'success') throw new Error('The Agent Registry would refuse this. Nothing was sent.');
    const expiry = TransactionExpiry.fromDate(new Date(Date.now() + 600000));
    return registryUpdate(registry, name, message, ownerEnergy).addMetadata({ sender: owner, nonce, expiry }).build();
}

/** The most that the owner pays for one registry call. Undefined where Concordium sponsors it. */
export async function ownerFee(client: ConcordiumGRPCClient, registry: Registry) {
    if (registry.sponsor) return undefined;
    const call = registryUpdate(
        registry,
        'CIS-8004.register',
        registrationBytes({ url: `https://a.b/${'x'.repeat(200)}` }),
        ownerEnergy
    );
    return convertEnergyToMicroCcd(Transaction.getEnergyCost(call), await client.getBlockChainParameters());
}

export const prepareRegistration = (
    client: ConcordiumGRPCClient,
    registry: Registry,
    owner: AccountAddress.Type,
    card?: Card
) => prepareCall(client, registry, owner, 'CIS-8004.register', registrationBytes(card));

/** Let another account pay for this agent. That account signs its consent and the owner sends the call. */
export async function prepareBinding(
    client: ConcordiumGRPCClient,
    registry: Registry,
    token: bigint,
    owner: AccountAddress.Type,
    payer: AccountAddress.Type,
    sign: AccountSigner['sign']
) {
    const before = await finalizedBinding(client, registry, token, owner);
    if (!before.owned) throw new Error('This account does not own the Agent ID.');
    const message = await bindingBytes(
        { registry, token, owner, payer, nonce: before.nonce, deadline: BigInt(Date.now() + 600000) },
        await client.getAccountInfo(payer),
        sign
    );
    return prepareCall(client, registry, owner, 'CIS-8004.setAgentWallet', message);
}

/** A public key of another chain, as the registry stores it. */
export type ExternalKey = { namespace: string; type: 'secp256k1-uncompressed' | 'ed25519'; hex: string };
const isSolanaKey = (namespace: string) => /^solana:[1-9A-HJ-NP-Za-km-z]{32}$/.test(namespace);
const textBytes = (value: string) => sized(Buffer.from(value, 'utf8'));
function keyBytes({ namespace, type, hex }: ExternalKey) {
    ensure(
        isSolanaKey(namespace)
            ? type === 'ed25519' && /^[0-9a-f]{64}$/.test(hex)
            : /^eip155:[1-9]\d{0,15}$/.test(namespace) &&
                  type === 'secp256k1-uncompressed' &&
                  /^04[0-9a-f]{128}$/.test(hex)
    );
    return Buffer.concat([textBytes(namespace), textBytes(type), sized(Buffer.from(hex, 'hex'))]);
}
const keyProof = (namespace: string) =>
    isSolanaKey(namespace) ? 'solana-ed25519-text' : 'ethereum-personal-sign-text';
/** What the key of the other chain signs. The text names everything, so the signature is useless anywhere else. */
export const keyText = (registry: Registry, owner: AccountAddress.Type, namespace: string, address: string) =>
    [
        'Allow the Concordium account below to register ownership of the external key identified by:',
        address,
        '',
        `Concordium account: ${owner.address}`,
        `Concordium network: ccd:${registry.genesis.slice(0, 32)}`,
        `Registry contract: <${registry.keys.index},${registry.subindex}>`,
        `Key namespace: ${namespace}`,
        `Scheme: ${keyProof(namespace)}`,
    ].join('\n');
export function keyRegistration(key: ExternalKey, signature: string) {
    ensure((isSolanaKey(key.namespace) ? /^0x[0-9a-f]{128}$/ : /^0x[0-9a-f]{130}$/).test(signature));
    // The last four bytes are the number of extra entries. The wallet publishes none.
    return Buffer.concat([
        keyBytes(key),
        textBytes(keyProof(key.namespace)),
        sized(Buffer.from(signature.slice(2), 'hex')),
        Buffer.alloc(4),
    ]).toString('hex');
}
export const keyParameter = (key: ExternalKey) => keyBytes(key).toString('hex');
/** Let an Agent ID refer to a registered key, or to none. An Agent ID holds one reference at most. */
export const referenceBytes = (registry: Registry, token: bigint, key?: ExternalKey) =>
    Buffer.concat([
        tokenBytes(token),
        key
            ? Buffer.concat([
                  Buffer.from([1]),
                  u64(registry.keys.index),
                  u64(registry.subindex),
                  Buffer.from([0]),
                  keyBytes(key),
              ])
            : Buffer.from([0]),
    ]).toString('hex');
/** Whether the events of a finalized call show exactly this reference. The event ends with the time. */
export const hasReference = (events: string[], parameter: string) =>
    events.length === 1 && events[0].startsWith(`f2${parameter}`) && events[0].length === parameter.length + 18;

/** The Concordium account that a key belongs to, read from a finalized block. */
export async function ownerOfKey(client: ConcordiumGRPCClient, registry: Registry, key: ExternalKey) {
    const { contract, block } = await pinned(client, registry, 'CIS-8.ownerOfKey');
    const result = await client.invokeContract(
        {
            contract,
            method: ReceiveName.fromString('CIS-8.ownerOfKey'),
            parameter: Parameter.fromHexString(keyParameter(key)),
        },
        block
    );
    ensure(result.tag === 'success' && result.returnValue);
    const bytes = Buffer.from(ReturnValue.toBuffer(result.returnValue));
    if (bytes.length === 1 && bytes[0] === 0) return undefined;
    ensure(bytes.length > 33 && bytes[0] === 1);
    return AccountAddress.fromBuffer(Uint8Array.from(bytes.subarray(1, 33)).buffer).address;
}
