// Pays the requests of connected agents without a click, within the limits that the owner approved.
// Every agent has a session of its own. The key of its account lives only in the memory of this worker. It is gone when
// the owner pauses, revokes or edits the permissions, switches the network, or closes the browser.
import {
    AccountAddress,
    AccountTransaction,
    CcdAmount,
    ConcordiumGRPCWebClient,
    ConcordiumHdWallet,
} from '@concordium/web-sdk';
import { mnemonicToSeedSync } from '@scure/bip39';
import { sleep } from 'wallet-common-helpers';
import { Buffer } from 'buffer/';
import { ExtensionMessageHandler } from '@messaging';
import { GRPCTIMEOUT } from '@shared/constants/networkConfiguration';
import {
    storedCredentials,
    storedCurrentNetwork,
    storedEncryptedSeedPhrase,
    storedIdentities,
} from '@shared/storage/access';
import { CreationStatus } from '@shared/storage/types';
import { decrypt } from '@shared/utils/crypto';
import { isIdentityOfCredential } from '@shared/utils/identity-helpers';
import { logError } from '@shared/utils/log-helpers';
import { getNet } from '@shared/utils/network-helpers';
import { getDefaultExpiry, sendTransaction } from '@shared/utils/transaction-helpers';
import {
    AgentError,
    AutomaticRequest,
    AutomaticState,
    callCompanion,
    exclusive,
    forget,
    isRemote,
    LiveGrant,
    LiveOrder,
    markSent,
    networkFee,
    openPort,
    paymentTransaction,
    preflight,
    release,
    reportFees,
    reserve,
    settle,
    Transport,
    watchCompanion,
} from '@popup/popupX/pages/AgentWallet/live';
import {
    AgentAccounts,
    agentAccounts,
    checkUsdc,
    openBefore,
    isUsdc,
    paysUsdc,
    Refusal,
    usedAccounts,
} from '@popup/popupX/pages/AgentWallet/usdc';
import { memoryStoreAccess, MemoryStoreKeys } from './memory-store';

const INTERVAL = 1000;
const REPLY_TIMEOUT = 25000;
const REPORT_FEES_EVERY = 60000;
const UNREACHABLE_AFTER = 300000;
const FORGET_PASSCODE_AFTER = 30000;
/** Let a payment reach finality before the next one, so that both get the right sequence number. */
const SPACING = 60000;

type Session = {
    agent: string;
    key: string;
    /** The accounts that pay USDC, if the owner set a limit for USDC. */
    usdc?: AgentAccounts;
    grant: LiveGrant;
    epoch: number;
    client: ConcordiumGRPCWebClient;
    transport: Transport;
    close: () => void;
    sentAt: number;
    reportedAt: number;
};
const sessions = new Map<string, Session>();
const ended = new Map<string, string>();
const isCurrent = (s: Session) => sessions.get(s.agent) === s;
/** For an agent that comes through a relay, this worker itself holds the request list. */
let relayTransport: Transport | undefined;
export const setRelayTransport = (transport: Transport) => {
    relayTransport = transport;
};
/** While it is on, the badge of the wallet icon says so. */
export const paysAutomatically = () => sessions.size > 0;
const showBadge = () => chrome.action.setBadgeText({ text: paysAutomatically() ? 'AUTO' : '' });

/** An open port keeps this worker alive and avoids a new process for every question. */
function createTransport() {
    // Chrome gives a permission only to a worker that starts after the owner allowed it.
    if (!chrome.runtime.connectNative)
        throw new Error('Chrome is still applying the new permission. Close the wallet for a minute, then try again.');
    let port: chrome.runtime.Port | undefined;
    let waiting:
        | { resolve: (reply: { result?: unknown; error?: string }) => void; reject: (e: Error) => void }
        | undefined;
    const close = (reason = 'disconnected') => {
        port?.disconnect();
        port = undefined;
        waiting?.reject(new Error(reason));
        waiting = undefined;
    };
    // The session asks one question at a time, so replies need no number.
    const transport: Transport = (message) =>
        new Promise((resolve, reject) => {
            if (!port) {
                const opened = openPort();
                opened.onMessage.addListener((reply) => {
                    if (port !== opened) return;
                    waiting?.resolve(reply);
                    waiting = undefined;
                });
                opened.onDisconnect.addListener(() => {
                    const { lastError } = chrome.runtime;
                    if (port === opened) close(lastError?.message);
                });
                port = opened;
            }
            const timer = setTimeout(() => close('timeout'), REPLY_TIMEOUT);
            waiting = {
                resolve: (reply) => {
                    clearTimeout(timer);
                    resolve(reply);
                },
                reject: (e) => {
                    clearTimeout(timer);
                    reject(e);
                },
            };
            port.postMessage(message);
        });
    return { transport, close };
}

export function stop(agent: string, reason?: string) {
    sessions.get(agent)?.close();
    sessions.delete(agent);
    if (reason) ended.set(agent, reason);
    else ended.delete(agent);
    showBadge();
}

type ContextQuery = { getContexts?: (filter: { contextTypes: string[] }) => Promise<unknown[]> };
const contexts = chrome.runtime as unknown as ContextQuery;
/**
 * Chrome normally stops this worker soon after the wallet is closed, and the passcode is forgotten with it.
 * A session or a relay connection keeps the worker alive, so forget the passcode here. Then at most the key of the agent account remains.
 */
let lastOpen = 0;
export async function forgetPasscode() {
    const open = await contexts.getContexts?.({ contextTypes: ['POPUP', 'TAB', 'SIDE_PANEL'] });
    if (!open || open.length) lastOpen = Date.now();
    else if (Date.now() - lastOpen > FORGET_PASSCODE_AFTER && memoryStoreAccess(MemoryStoreKeys.Passcode).get())
        memoryStoreAccess(MemoryStoreKeys.Passcode).set('');
}

async function unlock(passcode: string) {
    const encrypted = await storedEncryptedSeedPhrase.get();
    if (!encrypted) throw new Error('This wallet has no recovery phrase.');
    try {
        return Buffer.from(mnemonicToSeedSync(await decrypt(encrypted, passcode))).toString('hex');
    } catch {
        throw new Error('Incorrect passcode.');
    }
}

async function signingKey(seed: string, grant: LiveGrant) {
    const network = await storedCurrentNetwork.get();
    if (network?.genesisHash !== grant.network) throw new Error('The agent is connected on another network.');
    const credentials = (await storedCredentials.get(grant.network)) ?? [];
    const confirmed = credentials.filter((c) => c.status === CreationStatus.Confirmed);
    const credential = confirmed.find((c) => c.address === grant.payer);
    const identity = (await storedIdentities.get(grant.network))?.find((i) =>
        credential ? isIdentityOfCredential(i)(credential) : false
    );
    if (!credential || !identity) throw new Error('The account of the agent is not in this wallet.');
    if (confirmed.length < 2) throw new Error('Create a separate account for the agent first.');
    const key = ConcordiumHdWallet.fromHex(seed, getNet(network)).getAccountSigningKey(
        identity.providerIndex,
        identity.index,
        credential.credNumber
    );
    return { network, key: key.toString('hex') };
}

/** The same steps as a click on Pay: check, reserve, sign, record the hash, send. */
async function pay(s: Session, order: LiveOrder) {
    const { agent, client, grant, epoch, transport } = s;
    const id = { epoch, id: order.id };
    const refuse = async (reason?: string) => {
        try {
            await callCompanion(agent, 'decline', { ...id, reason }, transport);
        } catch (e) {
            // A companion from before 0.6.1 has no separate reason for the fee.
            if (!(e instanceof AgentError) || e.code !== 'invalid_reason') throw e;
            await callCompanion(agent, 'decline', { ...id, reason: 'over_limit' }, transport);
        }
    };
    const { type, payload } = paymentTransaction(order);
    const sender = AccountAddress.fromBase58(grant.payer);
    const fee = await networkFee(client, order);
    const { nonce } = await client.getNextAccountNonce(sender);
    try {
        await preflight(client, grant.network, grant.payer, order, fee, grant);
        await reserve(order, fee, grant);
    } catch (e) {
        if (!(e instanceof AgentError) || e.kind !== 'refused') throw e;
        await refuse(e.code);
        return;
    }
    try {
        await callCompanion(agent, 'claim', { ...id, fee: fee.microCcdAmount.toString() }, transport);
    } catch (e) {
        // Nothing was signed.
        await forget(order.id);
        if (e instanceof AgentError && ['over_limit', 'network_fee_over_limit'].includes(e.code ?? '')) {
            await refuse(e.code);
            return;
        }
        // The companion may have reserved it before the reply was lost.
        await release(agent, order, transport).catch(() => undefined);
        throw e;
    }
    let recorded = false;
    try {
        const transaction = { type, payload, header: { expiry: getDefaultExpiry(), sender, nonce } };
        await sendTransaction(client, transaction as AccountTransaction, s.key, async (hash, date) => {
            const expiry = date.getTime();
            if (!isCurrent(s)) throw new Error('Stopped.');
            await callCompanion(agent, 'signed', { ...id, hash, expiry }, transport);
            await markSent(order.id, hash, expiry);
            // The last moment at which a pause can stop it.
            if (!isCurrent(s)) throw new Error('Stopped.');
            recorded = true;
            Object.assign(s, { sentAt: Date.now() });
        });
    } catch (e) {
        logError(e);
        // After the hash is recorded the node may have accepted it, so only the chain decides. Never send again.
        if (!recorded) await release(agent, order, transport).catch(logError);
    }
}

/** Sign one USDC payment for the agent. Handing it out is the payment, so it is recorded here before that. */
async function payUsdc(s: Session, order: LiveOrder) {
    const { agent, grant, epoch, transport, usdc } = s;
    const id = { epoch, id: order.id };
    const refuse = (reason?: string) => callCompanion(agent, 'decline', { ...id, reason }, transport);
    if (!usdc) throw new AgentError('unapproved', 'The account of the agent for USDC is not in this wallet.');
    let sign;
    try {
        sign = await checkUsdc(grant.network, order, grant);
        await reserve(order, CcdAmount.zero(), grant);
    } catch (e) {
        if (!(e instanceof Refusal || (e instanceof AgentError && e.kind === 'refused'))) throw e;
        await refuse(e.code);
        return;
    }
    try {
        await callCompanion(agent, 'claim', { ...id, fee: '0' }, transport);
    } catch (e) {
        await forget(order.id);
        if (e instanceof AgentError && e.code === 'over_limit') {
            await refuse('over_limit');
            return;
        }
        await release(agent, order, transport).catch(() => undefined);
        throw e;
    }
    try {
        const signed = sign(usdc);
        await markSent(order.id, signed.hash, signed.expiry);
        // The last moment at which a pause can stop it.
        if (!isCurrent(s)) throw new Error('Stopped.');
        await callCompanion(agent, 'signed', { ...id, ...signed }, transport);
    } catch (e) {
        logError(e);
        // If the signature was recorded, this changes nothing. Then only the chain decides.
        await release(agent, order, transport).catch(logError);
    }
}

async function round(s: Session) {
    await forgetPasscode();
    const { agent, grant, transport } = s;
    if (grant.rules.expires <= Date.now()) throw new AgentError('unapproved', 'The access you approved has ended.');
    if ((await storedCurrentNetwork.get())?.genesisHash !== grant.network)
        throw new AgentError('unapproved', 'The wallet was switched to another network.');
    const { epoch, paused, open } = await watchCompanion(agent, transport);
    if (paused || epoch !== s.epoch) throw new AgentError('unapproved', 'The permissions were changed.');
    if (Date.now() - s.reportedAt > REPORT_FEES_EVERY) {
        Object.assign(s, { reportedAt: Date.now() });
        // Only information for the agent. An earlier companion does not know it.
        await reportFees(agent, s.client, grant, transport).catch(() => undefined);
    }
    if (!open) return;
    const { orders } = await callCompanion(agent, 'status', {}, transport);
    let unsettled = false;
    // eslint-disable-next-line no-await-in-loop
    for (const order of orders.filter((o) => o.status === 'submitted'))
        if (!(await settle(agent, s.client, order, transport).catch(() => undefined)) && !isUsdc(order))
            unsettled = true;
    if (unsettled && Date.now() - s.sentAt < SPACING) return;
    if (!orders.some((o) => o.status === 'pending' || o.status === 'approved')) return;
    await exclusive(async () => {
        // The owner may have handled it while this waited.
        const fresh = await callCompanion(agent, 'status', {}, transport);
        if (!isCurrent(s) || fresh.epoch !== s.epoch) return;
        // Whoever approves a payment holds the lock until it is signed. So this one was interrupted before that.
        const stuck = fresh.orders.find((o) => o.status === 'approved');
        if (stuck) await release(agent, stuck, transport);
        const next = fresh.orders.find((o) => o.status === 'pending' && !openBefore(o, fresh.orders).length);
        if (next) await (isUsdc(next) ? payUsdc : pay)(s, next);
    });
}

async function run(s: Session) {
    let failing: number | undefined;
    while (isCurrent(s)) {
        try {
            // eslint-disable-next-line no-await-in-loop
            await round(s);
            failing = undefined;
        } catch (e) {
            if (!isCurrent(s)) break;
            failing ??= Date.now();
            // Anything else can pass, for example when the node or the companion did not answer.
            const final = e instanceof AgentError && (e.kind === 'unapproved' || e.code === 'unpaired');
            if (final) stop(s.agent, e.message);
            else if (Date.now() - failing > UNREACHABLE_AFTER)
                stop(s.agent, 'The agent or the node could not be reached.');
        }
        // eslint-disable-next-line no-await-in-loop
        await sleep(INTERVAL);
    }
    // A payment that was interrupted by a stop may have opened the port once more.
    s.close();
}

async function start(agent: string, passcode: string) {
    if (!contexts.getContexts) throw new Error('Update Chrome to use automatic payments.');
    const seed = await unlock(passcode);
    stop(agent);
    const { transport, close } =
        relayTransport && isRemote(agent) ? { transport: relayTransport, close: () => undefined } : createTransport();
    try {
        const { grant, epoch } = await callCompanion(agent, 'status', {}, transport);
        if (!grant?.rules.automatic || grant.paused) throw new Error('Automatic payments are not allowed.');
        const { network, key } = await signingKey(seed, grant);
        const client = new ConcordiumGRPCWebClient(network.grpcUrl, network.grpcPort, { timeout: GRPCTIMEOUT });
        const usdc = paysUsdc(grant.rules) ? await agentAccounts(seed, grant.payer) : undefined;
        const used = usdc && usedAccounts(grant.rules, usdc);
        if (used && (used.base !== grant.base || used.sol !== grant.sol || used.near !== grant.near))
            throw new Error('The account of the agent for USDC is not in this wallet. Save the limits again.');
        const next = { agent, key, usdc, grant, epoch, client, transport, close, sentAt: 0, reportedAt: 0 };
        lastOpen = Date.now();
        sessions.set(agent, next);
        run(next).catch(logError);
    } catch (e) {
        close();
        throw e;
    }
    showBadge();
}

const state = (agent?: string): AutomaticState => ({
    active: Boolean(agent && sessions.has(agent)),
    ended: agent && ended.get(agent),
});

// A new worker has no session, whatever the badge of the previous one says.
chrome.action.setBadgeText({ text: '' });

const agentWalletHandler: ExtensionMessageHandler = (msg, _sender, respond) => {
    const request = msg.payload as AutomaticRequest;
    const agent = request.action === 'verify' ? undefined : request.agent;
    (async () => {
        if (request.action === 'verify') await unlock(request.passcode);
        if (request.action === 'start') await start(request.agent, request.passcode);
        if (request.action === 'stop') stop(request.agent);
        return state(agent);
    })().then(respond, (e: Error) => respond({ ...state(agent), error: e.message || 'Unable to complete this step.' }));
    return true;
};
export default agentWalletHandler;
