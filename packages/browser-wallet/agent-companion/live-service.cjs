// Live companion. It has no key, no signing code and no network access. The wallet window signs
// one order at a time after the owner approves it, and reports the outcome that it read on chain.
const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');
const { requireThat, fields, units } = require('./policy.cjs');
const policy = require('./live-policy.cjs');
const hash = (value) => createHash('sha256').update(value).digest();
/** Only a hash of the wallet credential is stored. */
const holds = (auth, stored) =>
    typeof auth === 'string' && Boolean(stored) && timingSafeEqual(hash(auth), Buffer.from(stored, 'hex'));
const unresolved = ['pending', 'approved', 'submitted'];
const forAgent = (o) => ({
    id: o.id,
    order: o.order,
    status: o.status,
    simulation: false,
    network: policy.networks[o.network],
    asset: o.asset,
    amount: o.amount,
    decimals: o.decimals,
    payTo: o.payTo,
    ...(o.hash ? { transaction: o.hash } : {}),
    ...(o.block ? { block: o.block } : {}),
    ...(o.reason ? { reason: o.reason } : {}),
});
function service({ load, save, client, now = Date.now }) {
    const state = load() || policy.empty();
    let locked = false;
    function commit() {
        state.last = Math.max(now(), state.last);
        // Never continue on a partially committed reservation.
        try {
            save(state);
        } catch {
            locked = true;
            throw new Error('storage_failure');
        }
    }
    commit();
    function snapshot() {
        const own = Object.values(state.orders)
            .filter((o) => policy.isOwn(state, o))
            .reverse();
        const open = own.filter((o) => unresolved.includes(o.status));
        return {
            client,
            epoch: state.epoch,
            grant: state.grant,
            books: state.grant
                ? Object.fromEntries(
                      Object.keys(state.grant.rules.assets).map((a) => [a, policy.book(state, a, now())])
                  )
                : {},
            orders: [...open, ...own.filter((o) => !unresolved.includes(o.status)).slice(0, 32)],
        };
    }
    function budget() {
        const { grant } = state;
        return {
            network: policy.networks[grant.network],
            payer: grant.payer,
            paused: Boolean(grant.paused),
            approval: 'The owner approves every payment in the wallet.',
            recipients: grant.rules.recipients,
            expires: grant.rules.expires || null,
            assets: Object.entries(grant.rules.assets).map(([asset, caps]) => {
                const b = policy.book(state, asset, now());
                const left = (limit, used) => String(units(limit) > units(used) ? units(limit) - units(used) : 0n);
                return {
                    asset,
                    decimals: caps.decimals,
                    perPayment: caps.per,
                    leftToday: left(caps.daily, b.today),
                    leftTotal: left(caps.total, b.spent),
                    paymentsLeftToday: Math.max(0, caps.count - b.count),
                };
            }),
        };
    }
    function own(args) {
        const o = typeof args.id === 'string' && Object.hasOwn(state.orders, args.id) && state.orders[args.id];
        requireThat(o && policy.isOwn(state, o), 'not_found');
        return o;
    }
    /** The owner sees this request in the wallet. The name is a claim made by the agent. */
    function request(app) {
        state.app = app;
        if (!state.grant) state.requested = app;
        commit();
    }
    function agent(op, args, time) {
        if (op === 'connect') {
            fields(args, ['app']);
            requireThat(typeof args.app === 'string' && /^[A-Za-z0-9 .-]{1,40}$/.test(args.app), 'invalid_name');
            request(args.app);
            return { connected: Boolean(state.authority && state.grant) };
        }
        if (!state.authority || !state.grant) {
            if (op === 'get_budget') request(state.app || 'Local agent');
            throw new Error('not_paired');
        }
        if (op === 'get_budget') {
            fields(args, []);
            return budget();
        }
        if (op === 'propose_payment') {
            const o = policy.propose(state, args, time);
            commit();
            return forAgent(o);
        }
        fields(args, ['id']);
        const o = own(args);
        if (op === 'cancel_proposal') {
            requireThat(o.status === 'pending' || o.status === 'cancelled', 'already_handled');
            o.status = 'cancelled';
            commit();
        } else requireThat(op === 'payment_status', 'unknown_method');
        return forAgent(o);
    }
    function disconnect() {
        policy.stop(state);
        Object.assign(state, { grant: null, authority: null, requested: null });
    }
    function wallet(op, args, time) {
        if (op === 'status') return;
        if (op === 'lock') {
            policy.stop(state);
            return;
        }
        // Reporting on an order that may be on chain must work after a pause or a policy edit.
        if (op === 'settle') {
            fields(args, ['id', 'outcome', 'block']);
            const o = own(args);
            requireThat(o.status === 'submitted', 'already_handled');
            if (args.outcome === 'finalized') {
                requireThat(/^[a-f0-9]{64}$/.test(args.block), 'invalid_block');
                o.status = 'finalized';
                o.block = args.block;
            } else {
                requireThat(['rejected', 'not_included'].includes(args.outcome), 'invalid_outcome');
                policy.refund(state, o, time, args.outcome);
            }
            return;
        }
        if (op === 'release') {
            fields(args, ['id']);
            const o = own(args);
            // No hash was recorded, and the wallet records one before it broadcasts.
            requireThat(o.status === 'approved', 'already_handled');
            policy.refund(state, o, time, 'not_signed');
            return;
        }
        requireThat(args.epoch === state.epoch, 'stale_review');
        const { epoch, ...input } = args;
        switch (op) {
            case 'configure':
                fields(input, ['profile']);
                requireThat(input.profile?.client === client, 'wrong_client');
                policy.configure(state, input.profile, time);
                break;
            case 'claim':
                fields(input, ['id']);
                policy.claim(state, own(input), time);
                break;
            case 'signed': {
                fields(input, ['id', 'hash', 'expiry']);
                const o = own(input);
                requireThat(o.status === 'approved' && !state.grant.paused, 'already_handled');
                requireThat(
                    /^[a-f0-9]{64}$/.test(input.hash) && Number.isSafeInteger(input.expiry) && input.expiry > time,
                    'invalid_transaction'
                );
                Object.assign(o, { hash: input.hash, expiry: input.expiry, status: 'submitted' });
                break;
            }
            case 'decline': {
                fields(input, ['id']);
                const o = own(input);
                requireThat(o.status === 'pending', 'already_handled');
                o.status = 'declined';
                break;
            }
            case 'revoke':
                fields(input, []);
                disconnect();
                break;
            default:
                throw new Error('unknown_method');
        }
    }
    async function handle({ role, op, args = {}, auth }) {
        requireThat(!locked, 'storage_failure');
        const time = now();
        requireThat(time >= state.last, 'clock_rollback');
        for (const o of Object.values(state.orders))
            if (o.status === 'pending' && o.expires <= time) o.status = 'expired';
        if (role === 'agent') return agent(op, args, time);
        requireThat(role === 'wallet', 'unpaired');
        if (op === 'hello') return { client, requested: state.requested || null, connected: Boolean(state.authority) };
        if (op === 'pair') {
            // The latest wallet wins and the earlier permissions end. The wallet compares the permissions
            // with its own copy, so a program that pairs here cannot widen what the owner agreed to.
            fields(args, []);
            const { requested } = state;
            disconnect();
            const key = randomBytes(32).toString('hex');
            Object.assign(state, { requested, authority: hash(key).toString('hex') });
            commit();
            return { auth: key, ...snapshot() };
        }
        requireThat(holds(auth, state.authority), 'unpaired');
        // Work on a copy. A refused request must not leave a half-applied policy or reservation behind.
        const before = structuredClone(state);
        try {
            wallet(op, args, time);
        } catch (e) {
            Object.assign(state, before);
            throw e;
        }
        commit();
        if (op === 'revoke') return { revoked: true };
        return snapshot();
    }
    let queue = Promise.resolve();
    function dispatch(request) {
        const next = queue.then(() => handle(request));
        queue = next.catch(() => {});
        return next;
    }
    return { dispatch };
}
module.exports = { service };
