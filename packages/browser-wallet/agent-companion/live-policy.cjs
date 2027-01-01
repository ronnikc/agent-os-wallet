// Limits for real payments. The wallet signs, this journal decides whether it may be asked to.
// Amounts are atomic decimal strings. Only the wallet may supply token precision or limits.
const { Buffer } = require('node:buffer');
const { randomUUID, createHash } = require('node:crypto');
const { requireThat, fields, units, day, merchantOrigin } = require('./policy.cjs');
const networks = Object.freeze({
    '9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478': 'mainnet',
    '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796': 'testnet',
});
/** USDC next to each Concordium network. Only Circle's own contracts count, under the name that each of them signs with. */
const usdcNetworks = Object.freeze({
    '9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478': {
        'base:USDC': {
            id: 'eip155:8453',
            contract: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
            name: 'USD Coin',
            version: '2',
        },
        'xdc:USDC': {
            id: 'eip155:50',
            contract: '0xfa2958cb79b0491cc627c1557f441ef849ca8eb1',
            name: 'USDC',
            version: '2',
        },
        'sol:USDC': {
            id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
            mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        },
        'near:USDC': {
            id: 'near:mainnet',
            token: '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1',
        },
    },
    '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796': {
        'base:USDC': {
            id: 'eip155:84532',
            contract: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
            name: 'USDC',
            version: '2',
        },
        'xdc:USDC': {
            id: 'eip155:51',
            contract: '0xb5ab69f7bbada22b28e79c8ffaece55ef1c771d4',
            name: 'USDC',
            version: '2',
        },
        'sol:USDC': {
            id: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
            mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
        },
        'near:USDC': {
            id: 'near:testnet',
            token: '3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af',
        },
    },
});
const isUsdc = (asset) => ['base:USDC', 'xdc:USDC', 'sol:USDC', 'near:USDC'].includes(asset);
/** Base and XDC use one account, and Solana and NEAR have their own. */
const usdcAccount = (grant, asset) => grant[{ 'sol:USDC': 'sol', 'near:USDC': 'near' }[asset] ?? 'base'];
/** Where an asset lives, or undefined if it is not USDC on a network that belongs to this Concordium network. */
const usdcNetwork = (network, asset) =>
    Object.hasOwn(usdcNetworks, network) && isUsdc(asset) ? usdcNetworks[network][asset] : undefined;
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const reviewTime = 600000;
const dayTime = 86400000;
const longestAutomatic = 31 * dayTime;
const fullJournal = 5000;
/** Decode a Concordium address, base58check with version byte 1. Returns the 32 account bytes as hex. */
function address(value) {
    requireThat(typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{50}$/.test(value), 'invalid_address');
    let n = 0n;
    for (const c of value) n = n * 58n + BigInt(alphabet.indexOf(c));
    const hex = n.toString(16).padStart(74, '0');
    requireThat(hex.length === 74 && hex.startsWith('01'), 'invalid_address');
    const bytes = Buffer.from(hex, 'hex');
    const twice = createHash('sha256')
        .update(createHash('sha256').update(bytes.subarray(0, 33)).digest())
        .digest();
    requireThat(twice.subarray(0, 4).equals(bytes.subarray(33)), 'invalid_address');
    return hex.slice(2, 66);
}
const isBase = (value) => typeof value === 'string' && value.startsWith('0x');
/** An address on Base or XDC. The wallet checks the capital letters, which protect against typing mistakes. */
function baseAddress(value) {
    requireThat(
        typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0+$/.test(value),
        'invalid_address'
    );
    return value.toLowerCase();
}
/** An address on Solana is a number of 32 bytes. It is always shorter than one on Concordium, and has one spelling. */
const isSolana = (value) => typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
function solanaAddress(value) {
    requireThat(isSolana(value), 'invalid_address');
    let n = 0n;
    for (const c of value) n = n * 58n + BigInt(alphabet.indexOf(c));
    const zeros = value.match(/^1*/)[0].length;
    requireThat(zeros + (n ? Math.ceil(n.toString(16).length / 2) : 0) === 32, 'invalid_address');
    return value;
}
/** An account on NEAR is a public key, or a name with a dot. Nothing else here looks like that. */
const isNear = (value) =>
    typeof value === 'string' &&
    value.length <= 64 &&
    (/^[0-9a-f]{64}$/.test(value) || /^(?:[a-z0-9]+(?:[-_][a-z0-9]+)*\.)+[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(value));
function nearAddress(value) {
    requireThat(isNear(value), 'invalid_address');
    return value;
}
/** The last three bytes of a Concordium address select an alias of the same account. */
function account(value) {
    if (isBase(value)) return baseAddress(value);
    if (isNear(value)) return value;
    return isSolana(value) ? solanaAddress(value) : address(value).slice(0, 58);
}
const sameAccount = (a, b) => account(a) === account(b);

function checkRules(input, now) {
    requireThat(input && typeof input === 'object', 'invalid_policy');
    const { automatic = false, ...rules } = input;
    fields(rules, ['assets', 'recipients', 'expires']);
    requireThat(typeof automatic === 'boolean', 'invalid_policy');
    // Nobody looks at an automatic payment first, so it needs an end date.
    requireThat(!automatic || (rules.expires > now && rules.expires <= now + longestAutomatic), 'invalid_automatic');
    requireThat(Number.isSafeInteger(rules.expires) && (rules.expires === 0 || rules.expires > now), 'invalid_policy');
    requireThat(
        rules.recipients === null ||
            (Array.isArray(rules.recipients) && rules.recipients.length > 0 && rules.recipients.length <= 32),
        'invalid_recipients'
    );
    rules.recipients?.forEach(account);
    requireThat(rules.assets && typeof rules.assets === 'object' && !Array.isArray(rules.assets), 'invalid_policy');
    const names = Object.keys(rules.assets);
    requireThat(names.length > 0 && names.length <= 16, 'invalid_policy');
    for (const name of names) {
        requireThat(isUsdc(name) || /^[A-Za-z0-9.%-]{1,128}$/.test(name), 'unsupported_asset');
        const caps = rules.assets[name];
        fields(caps, ['decimals', 'per', 'daily', 'total', 'count']);
        requireThat(
            Number.isInteger(caps.decimals) &&
                caps.decimals >= 0 &&
                caps.decimals <= 255 &&
                ((name !== 'CCD' && !isUsdc(name)) || caps.decimals === 6),
            'invalid_decimals'
        );
        requireThat(
            units(caps.per) <= units(caps.daily) &&
                units(caps.daily) <= units(caps.total) &&
                Number.isSafeInteger(caps.count) &&
                caps.count >= 0 &&
                caps.count <= 1000,
            'invalid_caps'
        );
    }
    return structuredClone(input);
}
const empty = () => ({ version: 1, epoch: 0, last: 0, grant: null, orders: {}, accounts: {} });
/** Stop new work. An order that may already be on chain keeps its state until it is reconciled. */
function stop(state) {
    state.epoch += 1;
    for (const o of Object.values(state.orders)) if (o.status === 'pending') o.status = 'cancelled';
    if (state.grant) state.grant.paused = true;
}
const ledgerKey = ({ network, payer }) => network + ':' + address(payer);
const isOwn = (state, o) => Boolean(state.grant) && o.ledger === ledgerKey(state.grant);
function book(state, asset, now) {
    const books = (state.accounts[ledgerKey(state.grant)] ??= {});
    if (!Object.hasOwn(books, asset)) books[asset] = { spent: '0', today: '0', count: 0, date: day(now) };
    const b = books[asset];
    if (b.date !== day(now)) Object.assign(b, { today: '0', count: 0, date: day(now) });
    return b;
}
function configure(state, input, now) {
    const { agentId, base, sol, near, ...required } = input;
    fields(required, ['name', 'payer', 'network', 'client', 'rules']);
    if (agentId !== undefined) {
        // Public registry data that the wallet read from the chain. The agent may show it to a merchant.
        fields(agentId, ['token', 'contract', 'owner']);
        requireThat(/^\d{1,20}$/.test(agentId.token) && /^<\d{1,10},0>$/.test(agentId.contract), 'invalid_agent_id');
        address(agentId.owner);
    }
    requireThat(typeof input.name === 'string' && input.name.trim() && input.name.length <= 40, 'invalid_name');
    requireThat(typeof input.network === 'string' && Object.hasOwn(networks, input.network), 'unsupported_network');
    address(input.payer);
    const rules = checkRules(input.rules, now);
    // The accounts that pay USDC. The wallet derives them from the recovery phrase of the owner.
    if (base !== undefined) baseAddress(base);
    if (sol !== undefined) solanaAddress(sol);
    if (near !== undefined) requireThat(/^[0-9a-f]{64}$/.test(near), 'invalid_address');
    requireThat(
        Object.keys(rules.assets).every(
            (asset) => !isUsdc(asset) || (usdcAccount(input, asset) !== undefined && usdcNetwork(input.network, asset))
        ),
        'unsupported_asset'
    );
    requireThat(
        !rules.recipients?.some((r) => [input.payer, base, sol, near].some((own) => own && sameAccount(r, own))),
        'invalid_recipients'
    );
    requireThat(!state.grant || ledgerKey(state.grant) === ledgerKey(input), 'revoke_first');
    // Token precision is part of the recorded spend. Never reinterpret an existing total.
    for (const [name, caps] of Object.entries(state.grant?.rules.assets || {}))
        requireThat(
            !Object.hasOwn(rules.assets, name) || rules.assets[name].decimals === caps.decimals,
            'invalid_decimals'
        );
    stop(state);
    state.grant = { ...input, rules, paused: false };
}
/**
 * Every check that must hold when an order is proposed and again when the wallet is about to sign it.
 * The network fee is known only to the wallet. It counts towards the daily and total CCD limits.
 */
function assess(state, o, now, fee = 0n) {
    const { grant } = state;
    requireThat(grant && !grant.paused && o.epoch === state.epoch && isOwn(state, o), 'inactive');
    requireThat(now < o.expires && (!grant.rules.expires || now < grant.rules.expires), 'expired');
    requireThat(Object.hasOwn(grant.rules.assets, o.asset), 'unsupported_asset');
    requireThat(
        grant.rules.recipients === null || grant.rules.recipients.some((r) => sameAccount(r, o.payTo)),
        'recipient_blocked'
    );
    const caps = grant.rules.assets[o.asset];
    const b = book(state, o.asset, now);
    const value = units(o.amount);
    requireThat(
        value <= units(caps.per) &&
            value + units(b.today) <= units(caps.daily) &&
            value + units(b.spent) <= units(caps.total) &&
            b.count < caps.count,
        'over_limit'
    );
    const ccd = Object.hasOwn(grant.rules.assets, 'CCD') && grant.rules.assets.CCD;
    requireThat(ccd || !fee || !grant.rules.automatic, 'network_fee_over_limit');
    if (!ccd || !fee) return;
    const total = fee + (o.asset === 'CCD' ? value : 0n);
    const used = book(state, 'CCD', now);
    requireThat(
        total + units(used.today) <= units(ccd.daily) && total + units(used.spent) <= units(ccd.total),
        'network_fee_over_limit'
    );
}
/** Forget old requests that were never approved, so an agent cannot fill the journal. What was paid stays. */
function tidy(state, now) {
    const over = ['cancelled', 'declined', 'expired'];
    if (Object.keys(state.orders).length < fullJournal / 5) return;
    for (const o of Object.values(state.orders))
        if (over.includes(o.status) && !o.fee && o.created <= now - dayTime) delete state.orders[o.id];
}
/** The largest payment that fits now, with its network fee. */
function largest(state, asset, now, fee) {
    const { assets } = state.grant.rules;
    const caps = assets[asset];
    const b = book(state, asset, now);
    if (b.count >= caps.count) return '0';
    const ccd = Object.hasOwn(assets, 'CCD') && assets.CCD;
    const used = ccd && book(state, 'CCD', now);
    const room = ccd ? [units(ccd.daily) - units(used.today) - fee, units(ccd.total) - units(used.spent) - fee] : [];
    if (room.some((n) => n < 0n) || (!ccd && fee && state.grant.rules.automatic)) return '0';
    const most = [units(caps.per), units(caps.daily) - units(b.today), units(caps.total) - units(b.spent)];
    if (asset === 'CCD') most.push(...room);
    const least = most.reduce((a, n) => (n < a ? n : a));
    return String(least > 0n ? least : 0n);
}
/** `fee` is what the wallet last reported for this asset. The exact fee counts when the payment is claimed. */
function propose(state, args, now, perHour, fee) {
    fields(args, ['order', 'origin', 'payTo', 'asset', 'amount']);
    requireThat(typeof args.asset === 'string' && !isUsdc(args.asset), 'unsupported_asset');
    address(args.payTo);
    return enter(state, args, now, perHour, undefined, fee);
}
/** Read the price of an x402 shop: the header in base64, or the JSON answer of shops that send no header. */
function readPrice(text) {
    requireThat(typeof text === 'string' && text.length <= 8192, 'invalid_offer');
    const plain = text.trimStart().startsWith('{');
    requireThat(plain || /^[A-Za-z0-9+/_-]+=*$/.test(text), 'invalid_offer');
    let price;
    try {
        price = JSON.parse(plain ? text : Buffer.from(text, 'base64').toString('utf8'));
    } catch {
        throw new Error('invalid_offer');
    }
    requireThat([1, 2].includes(price?.x402Version) && Array.isArray(price.accepts), 'invalid_offer');
    // Shops that speak both versions name the service only in the offers of version 1.
    const url = price.accepts.find((a) => typeof a?.resource === 'string')?.resource;
    const resource = price.resource ?? (url && { url });
    requireThat(typeof resource?.url === 'string' && URL.canParse(resource.url), 'invalid_offer');
    return { ...price, resource };
}
/** Whether an offer asks for an exact amount of Circle's USDC on one network, and for nothing else. */
function isPayable(a, chain) {
    if (a?.scheme !== 'exact' || a.network !== chain.id || typeof a.asset !== 'string') return false;
    if (chain.token) return a.asset === chain.token;
    const extra = a.extra ?? {};
    if (chain.mint)
        // The service pays the network fee. This wallet pays one recipient, which has a USDC account already.
        return (
            a.asset === chain.mint &&
            isSolana(extra.feePayer) &&
            (extra.splits === undefined || (Array.isArray(extra.splits) && !extra.splits.length)) &&
            !extra.ataCreationRequired &&
            (extra.transactionVersions === undefined ||
                (Array.isArray(extra.transactionVersions) && extra.transactionVersions.includes(0))) &&
            (extra.memo === undefined ||
                (typeof extra.memo === 'string' && extra.memo && Buffer.byteLength(extra.memo) <= 256))
        );
    return (
        a.asset.toLowerCase() === chain.contract &&
        extra.name === chain.name &&
        extra.version === chain.version &&
        [undefined, 'eip3009'].includes(extra.assetTransferMethod)
    );
}
/** The first offer that this wallet can pay: an exact amount of Circle's USDC, for which the owner set a limit. */
function usdcOffer(grant, text) {
    const { accepts, resource, extensions } = readPrice(text);
    const payable = Object.keys(grant.rules.assets).filter((asset) => usdcNetwork(grant.network, asset));
    const assetOf = (a) => payable.find((asset) => isPayable(a, usdcNetwork(grant.network, asset)));
    const accepted = accepts.find(assetOf);
    requireThat(accepted, 'unsupported_offer');
    requireThat(Number.isSafeInteger(accepted.maxTimeoutSeconds) && accepted.maxTimeoutSeconds > 0, 'invalid_offer');
    return { asset: assetOf(accepted), offer: { resource, accepted, ...(extensions ? { extensions } : {}) } };
}
function proposeX402(state, args, now, perHour) {
    fields(args, ['order', 'payment_required']);
    requireThat(state.grant && !state.grant.paused, 'inactive');
    requireThat(Object.keys(state.grant.rules.assets).some(isUsdc), 'unsupported_asset');
    const { asset, offer } = usdcOffer(state.grant, args.payment_required);
    const { payTo, amount, extra } = offer.accepted;
    if (asset === 'sol:USDC') {
        solanaAddress(payTo);
        requireThat(solanaAddress(extra.feePayer) !== state.grant.sol, 'invalid_address');
    } else if (asset === 'near:USDC') nearAddress(payTo);
    else baseAddress(payTo);
    const { origin } = new URL(offer.resource.url);
    return enter(state, { order: args.order, origin, payTo, asset, amount }, now, perHour, offer);
}
/** Write a checked request into the journal. */
function enter(state, args, now, perHour = Infinity, offer = undefined, fee = 0n) {
    requireThat(typeof args.order === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(args.order), 'invalid_order');
    merchantOrigin(args.origin);
    requireThat(units(args.amount) > 0n, 'invalid_units');
    const { grant } = state;
    requireThat(grant && !grant.paused, 'inactive');
    const payer = offer ? usdcAccount(grant, args.asset) : grant.payer;
    requireThat(!sameAccount(args.payTo, payer), 'invalid_address');
    const existing = Object.values(state.orders).find((x) => x.order === args.order && isOwn(state, x));
    if (existing) {
        requireThat(
            ['origin', 'payTo', 'asset', 'amount'].every((k) => existing[k] === args[k]),
            'order_conflict'
        );
        return existing;
    }
    tidy(state, now);
    const all = Object.values(state.orders);
    requireThat(all.length < fullJournal, 'journal_full');
    requireThat(all.filter((x) => x.created > now - dayTime / 24).length < perHour, 'too_many_requests');
    const o = {
        ...args,
        id: randomUUID(),
        epoch: state.epoch,
        ledger: ledgerKey(grant),
        network: grant.network,
        payer,
        ...(offer ? { offer } : {}),
        created: now,
        expires: now + reviewTime,
        status: 'pending',
    };
    assess(state, o, now, fee);
    requireThat(
        !Object.values(state.orders).some((x) => isOwn(state, x) && ['pending', 'approved'].includes(x.status)),
        'review_pending'
    );
    o.decimals = grant.rules.assets[o.asset].decimals;
    state.orders[o.id] = o;
    return o;
}
/** Add to a book, or take back from it. An amount from an earlier day leaves today alone. */
function move(state, asset, value, date, now) {
    const b = book(state, asset, now);
    b.spent = String(units(b.spent) + value);
    if (b.date === date) b.today = String(units(b.today) + value);
    return b;
}
/** Reserve the full amount and the network fee before the wallet is allowed to sign. */
function claim(state, o, fee, now) {
    requireThat(o.status === 'pending', 'already_handled');
    assess(state, o, now, units(fee));
    const b = move(state, o.asset, units(o.amount), day(now), now);
    move(state, 'CCD', units(fee), day(now), now);
    b.count += 1;
    o.fee = fee;
    o.day = b.date;
    o.status = 'approved';
}
/** Give a reservation back. Only valid when the chain proves that no amount moved. A rejected transaction still costs its fee. */
function refund(state, o, now, reason) {
    move(state, o.asset, -units(o.amount), o.day, now);
    if (reason !== 'rejected') move(state, 'CCD', -units(o.fee ?? '0'), o.day, now);
    o.status = 'failed';
    o.reason = reason;
}
module.exports = {
    networks,
    isUsdc,
    usdcNetwork,
    usdcAccount,
    address,
    sameAccount,
    empty,
    stop,
    isOwn,
    book,
    configure,
    largest,
    propose,
    proposeX402,
    claim,
    refund,
};
