// Lets agents outside this computer ask for payments, through a relay that the owner chose. Every agent has a key, a
// connection, a request list, limits and a history of its own.
// The relay only passes messages on. The request list, the limits and the history are kept here, and no message
// from the relay can approve, sign or change anything: it can only use the four functions that every agent has.
// A relay that was taken over could ask for payments of its own. So the owner sees the recipient and the amount of each
// payment first, or allows automatic payments within limits, to named accounts or to any account.
import { ConcordiumGRPCWebClient } from '@concordium/web-sdk';
import * as ed from '@noble/ed25519';
import { ExtensionMessageHandler } from '@messaging';
import { GRPCTIMEOUT } from '@shared/constants/networkConfiguration';
import { storedCurrentNetwork } from '@shared/storage/access';
import { logError } from '@shared/utils/log-helpers';
import {
    callCompanion,
    isRemote,
    LiveOrder,
    loadAgents,
    reportFees,
    settle,
    Transport,
} from '@popup/popupX/pages/AgentWallet/live';
import {
    parseCode,
    parseRelay,
    RelayApp,
    RelayRequest,
    RelayStatus,
    relayVersion,
} from '@popup/popupX/pages/AgentWallet/relay';
import { service } from '../../agent-companion/live-service.cjs';
import { forgetPasscode, paysAutomatically, setRelayTransport, stop } from './agent-wallet';

/** The only agent of earlier versions keeps its places in the storage. */
const placeOf = (key: string, agent: string) => (agent === 'main' ? key : `${key}:${agent}`);
const saved = (agent: string) => placeOf('agentWalletRelayV1', agent);
const journal = (agent: string) => placeOf('agentWalletRelayJournalV1', agent);
const idOf = (agent: string) => `relay:${agent}`;
const alarm = 'agentWalletRelay';
/** Chrome stops a worker after 30 seconds without messages. */
const PING_INTERVAL = 20000;
const SILENCE_LIMIT = 50000;
const REPLY_TIMEOUT = 15000;
const SETTLE_TIMEOUT = 8000;
const FEE_TIMEOUT = 4000;
const FEES_LAST = 60000;
const LONGEST_WAIT = 60000;
const MAX_MESSAGE = 16384;
const REQUESTS_PER_HOUR = 30;
const agentOps = ['get_budget', 'propose_payment', 'pay_x402', 'payment_status', 'cancel_proposal'];

type Remote = RelayApp & { secret: string; ended?: boolean };
type Request = { role: 'agent' | 'wallet'; op: string; args: Record<string, unknown>; auth?: string };
type Message = Parameters<Transport>[0];
type Journal = { orders: Record<string, LiveOrder> };
const codeOf = (e: unknown) => (e instanceof Error && /^[a-z_]{1,48}$/.test(e.message) ? e.message : 'wallet_error');

// --- The policy of the companion, with the storage of the extension in place of its file ---

type Engine = (request: Request) => Promise<unknown>;
type Link = {
    online: boolean;
    request: (type: string, content?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    close: () => void;
};
/** What this worker holds for one agent. */
type Channel = {
    agent: string;
    open: LiveOrder[];
    engine?: Promise<Engine>;
    queue: Promise<unknown>;
    current?: { secret: string; link?: Link };
    wait: number;
    /** When the network fee was read, and for which permissions. */
    fees?: { permission: string; at: number };
};
const channels = new Map<string, Channel>();
function channelOf(agent: string) {
    if (!/^[a-z0-9]{1,16}$/.test(agent)) throw new Error('unknown_agent');
    const found = channels.get(agent);
    if (found) return found;
    const channel: Channel = { agent, open: [], queue: Promise.resolve(), wait: 1000 };
    channels.set(agent, channel);
    return channel;
}

function showBadge() {
    const orders = Array.from(channels.values()).flatMap(({ open }) => open);
    const waiting = orders.filter((o) => o.expires > Date.now()).length;
    const count = waiting ? String(waiting) : '';
    chrome.action.setBadgeText({ text: paysAutomatically() ? 'AUTO' : count });
}

async function openEngine(channel: Channel): Promise<Engine> {
    const place = journal(channel.agent);
    const state = (await chrome.storage.local.get(place))[place] as Journal | undefined;
    let unsaved: Journal | undefined;
    const { dispatch } = service({
        client: 'relay',
        perHour: REQUESTS_PER_HOUR,
        load: () => state,
        save: (next: Journal) => {
            unsaved = next;
        },
    });
    const store = async () => {
        if (!unsaved) return;
        const next = unsaved;
        unsaved = undefined;
        await chrome.storage.local.set({ [place]: next });
        Object.assign(channel, { open: Object.values(next.orders).filter((o) => o.status === 'pending') });
        showBadge();
    };
    return (request) => dispatch(request).finally(store);
}
/** One request of an agent at a time. Nobody gets an answer before it is stored. */
function ask(channel: Channel, request: Request): Promise<unknown> {
    const box = channel;
    const next = box.queue.then(async () => {
        box.engine ??= openEngine(box);
        try {
            return await (
                await box.engine
            )(request);
        } catch (e) {
            // After a storage error the memory is ahead of the disk. Read it again.
            if (codeOf(e) === 'wallet_error') box.engine = undefined;
            throw e;
        }
    });
    box.queue = next.catch(() => undefined);
    return next;
}

const fromOwner = async ({ op, args, auth, agent = '' }: Message) =>
    ask(channelOf(agent), { role: 'wallet', op, args, auth });
const direct: Transport = (message) =>
    fromOwner(message).then(
        (result) => ({ result }),
        (e) => ({ error: codeOf(e) })
    );
setRelayTransport(direct);

/** The owner may have closed the wallet before the payment was final. Look it up when the agent asks. */
async function reconcile(agent: string, id: unknown) {
    const order = (await callCompanion(idOf(agent), 'status', {}, direct)).orders.find((o) => o.id === id);
    const network = await storedCurrentNetwork.get();
    if (order?.status !== 'submitted' || network?.genesisHash !== order.network) return;
    const client = new ConcordiumGRPCWebClient(network.grpcUrl, network.grpcPort, { timeout: GRPCTIMEOUT });
    await settle(idOf(agent), client, order, direct);
}
/** The network fee of today belongs to the budget. Without it, the agent learns about the fee only when it is refused. */
async function refreshFees(channel: Channel) {
    const id = idOf(channel.agent);
    const { grant, epoch } = await callCompanion(id, 'status', {}, direct);
    const network = await storedCurrentNetwork.get();
    if (!grant || network?.genesisHash !== grant.network) return;
    const permission = `${grant.network}:${epoch}`;
    if (channel.fees?.permission === permission && Date.now() - channel.fees.at < FEES_LAST) return;
    const client = new ConcordiumGRPCWebClient(network.grpcUrl, network.grpcPort, { timeout: GRPCTIMEOUT });
    await reportFees(id, client, grant, direct);
    Object.assign(channel, { fees: { permission, at: Date.now() } });
}
const within = (task: Promise<unknown>, time: number) =>
    Promise.race([
        task,
        new Promise((resolve) => {
            setTimeout(resolve, time);
        }),
    ]);

async function fromAgent(channel: Channel, op: unknown, args: unknown) {
    if (typeof op !== 'string' || !agentOps.includes(op)) throw new Error('unknown_method');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('invalid_input');
    const input = args as Record<string, unknown>;
    if (op === 'payment_status')
        await within(
            reconcile(channel.agent, input.id).catch(() => undefined),
            SETTLE_TIMEOUT
        );
    if (op === 'get_budget' || op === 'propose_payment')
        await within(
            refreshFees(channel).catch(() => undefined),
            FEE_TIMEOUT
        );
    return ask(channel, { role: 'agent', op, args: input });
}

// --- The connection to the relay ---

const failures: Record<string, string> = {
    unknown_code: 'The relay does not know this code. Check it, or start again in your agent app for a new one.',
    too_many_requests: 'Too many tries. Wait a few minutes and start again in your agent app.',
};
const unreachable = 'The relay could not be reached.';

/** Prove to the relay that this is the same wallet as before. The key exists only for this one connection. */
async function prove(origin: string, nonce: unknown, secret: string, known: boolean) {
    if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) throw new Error('invalid_challenge');
    // The address is part of it, so one relay cannot use the answer at another.
    const text = new TextEncoder().encode(`concordium-agent-wallet-relay:1:${origin}:${nonce}`);
    return {
        type: 'hello',
        known,
        key: ed.utils.bytesToHex(await ed.getPublicKey(secret)),
        signature: ed.utils.bytesToHex(await ed.sign(text, secret)),
    };
}

/** Resolves when the relay accepted the key. `closed` tells whether the relay said that it does not know it. */
function connect(
    { url, secret }: Pick<Remote, 'url' | 'secret'>,
    /** The agent that this connection belongs to, as soon as the owner approved it. */
    owner: () => Channel | undefined,
    closed: (ended: boolean) => void
): Promise<Link> {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/wallet`);
        const waiting = new Map<number, (reply: Record<string, unknown> | undefined) => void>();
        let count = 0;
        let heard = Date.now();
        let ended = false;
        let finished = false;
        const say = (message: object) => {
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
        };
        const timer = setInterval(() => {
            if (Date.now() - heard > SILENCE_LIMIT) socket.close();
            say({ type: 'ping' });
            showBadge();
            forgetPasscode().catch(logError);
        }, PING_INTERVAL);
        const link: Link = {
            online: false,
            request: (type, content = {}) =>
                new Promise((done, fail) => {
                    count += 1;
                    const id = count;
                    const limit = setTimeout(() => waiting.get(id)?.(undefined), REPLY_TIMEOUT);
                    waiting.set(id, (reply) => {
                        clearTimeout(limit);
                        waiting.delete(id);
                        const error = reply?.error as string;
                        if (reply && !error) done(reply);
                        else fail(new Error(reply ? failures[error] ?? 'The relay refused this.' : unreachable));
                    });
                    say({ ...content, type, id });
                }),
            close: () => socket.close(),
        };
        const finish = () => {
            if (finished) return;
            finished = true;
            clearInterval(timer);
            link.online = false;
            Array.from(waiting.values()).forEach((done) => done(undefined));
            reject(new Error(unreachable));
            closed(ended);
        };
        socket.onclose = finish;
        socket.onerror = finish;
        socket.onmessage = async ({ data }) => {
            if (typeof data !== 'string' || data.length > MAX_MESSAGE) return;
            heard = Date.now();
            try {
                const message = JSON.parse(data);
                switch (message.type) {
                    case 'challenge':
                        say(await prove(url, message.nonce, secret, Boolean(owner())));
                        break;
                    case 'ready':
                        link.online = true;
                        resolve(link);
                        break;
                    case 'reply':
                        waiting.get(message.id)?.(message);
                        break;
                    case 'gone':
                        ended = true;
                        socket.close();
                        break;
                    case 'call': {
                        const channel = owner();
                        say({
                            type: 'answer',
                            id: message.id,
                            ...(await (channel
                                ? fromAgent(channel, message.op, message.args)
                                : Promise.reject(new Error('not_paired'))
                            ).then(
                                (result) => ({ result }),
                                (e) => ({ error: codeOf(e) })
                            )),
                        });
                        break;
                    }
                    default:
                }
            } catch {
                // A relay that sends nonsense gets no answer.
            }
        };
    });
}

const readRemote = async (agent: string): Promise<Remote | undefined> =>
    (await chrome.storage.local.get(saved(agent)))[saved(agent)];
const writeRemote = (agent: string, remote: Remote) => chrome.storage.local.set({ [saved(agent)]: remote });
const ownerOf = (secret: string) => Array.from(channels.values()).find(({ current }) => current?.secret === secret);

/** Until the owner selects Connect. Then the same connection goes on as `current` of its agent. */
let asking: (Remote & { link: Link }) | undefined;

const remoteAgents = async () =>
    (await loadAgents()).filter(({ id }) => isRemote(id)).map(({ id }) => id.slice('relay:'.length));
/** Chrome wakes this worker up as long as one agent is connected. */
const keepAlarm = () =>
    Array.from(channels.values()).some(({ current }) => current)
        ? chrome.alarms.create(alarm, { periodInMinutes: 1 })
        : chrome.alarms.clear(alarm);

async function resume(agent: string) {
    const channel = channelOf(agent);
    if (channel.current) return;
    const remote = await readRemote(agent);
    if (!remote || remote.ended || channel.current) return;
    const mine: { secret: string; link?: Link } = { secret: remote.secret };
    channel.current = mine;
    await keepAlarm();
    try {
        mine.link = await connect(
            remote,
            () => (channel.current === mine ? channel : undefined),
            // eslint-disable-next-line @typescript-eslint/no-use-before-define
            (ended) => lost(remote.secret, ended)
        );
        channel.wait = 1000;
        // The owner may have moved the end date while the relay was away.
        const { grant } = await callCompanion(idOf(agent), 'status', {}, direct);
        if (grant) await mine.link.request('renew', { expires: grant.rules.expires });
    } catch {
        // `lost` tries again.
    }
}
async function lost(secret: string, ended: boolean) {
    if (asking?.secret === secret) asking = undefined;
    const channel = ownerOf(secret);
    if (!channel) return;
    const { agent } = channel;
    channel.current = undefined;
    const remote = await readRemote(agent);
    if (remote?.secret !== secret) return;
    if (ended) {
        // Nobody can ask any more, so do not keep the key of the agent account.
        stop(idOf(agent), 'The relay has ended this connection.');
        await writeRemote(agent, { ...remote, ended });
        await keepAlarm();
        return;
    }
    setTimeout(() => resume(agent).catch(logError), channel.wait * (1 + Math.random()));
    channel.wait = Math.min(channel.wait * 2, LONGEST_WAIT);
}
const resumeAll = async () => Promise.all((await remoteAgents()).map(resume));

async function forgetRemote(agent: string) {
    const channel = channelOf(agent);
    const link = channel.current?.link;
    channel.current = undefined;
    await chrome.storage.local.remove(saved(agent));
    await keepAlarm();
    // The wallet already refuses the agent, whatever the relay does with this.
    await link?.request('disconnect').catch(() => undefined);
    link?.close();
}

async function cancel() {
    const link = asking?.link;
    asking = undefined;
    await link?.request('deny').catch(() => undefined);
    link?.close();
}

async function pair(address: string, text: string) {
    const url = parseRelay(address);
    const code = parseCode(text);
    await cancel();
    const secret = ed.utils.bytesToHex(ed.utils.randomPrivateKey());
    const link = await connect(
        { url, secret },
        () => ownerOf(secret),
        (ended) => lost(secret, ended)
    );
    try {
        const { host } = await link.request('pair', { code });
        if (typeof host !== 'string' || !/^[a-z0-9.-]{1,253}$/.test(host)) throw new Error('The relay refused this.');
        asking = { url, secret, host, link };
    } catch (e) {
        link.close();
        throw e;
    }
}

/** The owner approved the permissions. Only now does the agent app get access. */
async function accept(id: string, expires: number) {
    if (!asking) throw new Error('The code has expired. Start again in your agent app.');
    const agent = isRemote(id) ? id.slice('relay:'.length) : '';
    const channel = channelOf(agent);
    if (channel.current) throw new Error('Another agent is connected here already.');
    const { link, ...remote } = asking;
    asking = undefined;
    await writeRemote(agent, remote);
    channel.current = { secret: remote.secret, link };
    await keepAlarm();
    try {
        await link.request('approve', { expires });
    } catch (e) {
        await forgetRemote(agent);
        throw e;
    }
}

async function call(message: Message) {
    const result = await fromOwner(message);
    const channel = channelOf(message.agent ?? '');
    if (message.op === 'revoke') await forgetRemote(channel.agent);
    // The relay ends the access of the app on the same day as the wallet.
    if (message.op === 'configure')
        channel.current?.link
            ?.request('renew', { expires: (message.args.profile as { rules: { expires: number } }).rules.expires })
            .catch(logError);
    return result;
}

async function status(): Promise<RelayStatus> {
    const app = ({ url, host }: RelayApp) => ({ url, host });
    const connected = await Promise.all(
        (
            await remoteAgents()
        ).map(async (agent) => {
            const remote = await readRemote(agent);
            if (!remote) return [];
            const online = Boolean(channelOf(agent).current?.link?.online);
            return [[idOf(agent), { ...app(remote), online, ended: Boolean(remote.ended) }]];
        })
    );
    return {
        version: relayVersion,
        ...(asking ? { asking: app(asking) } : {}),
        connected: Object.fromEntries(connected.flat()),
    };
}

chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === alarm) resumeAll().catch(logError);
});
resumeAll().catch(logError);

const agentRelayHandler: ExtensionMessageHandler = (msg, _sender, respond) => {
    const request = msg.payload as RelayRequest;
    if (request.action === 'call') {
        call(request.message).then(
            (result) => respond({ result }),
            (e) => respond({ error: codeOf(e) })
        );
        return true;
    }
    (async () => {
        if (request.action === 'pair') await pair(request.url, request.code);
        if (request.action === 'connect') await accept(request.agent, request.expires);
        if (request.action === 'cancel') await cancel();
        return status();
    })().then(
        (result) => respond({ result }),
        (e: Error) => respond({ error: e.message || 'Unable to complete this step.' })
    );
    return true;
};
export default agentRelayHandler;
