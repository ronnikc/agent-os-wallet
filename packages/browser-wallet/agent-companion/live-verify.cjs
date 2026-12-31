// Checks for the live companion. Uses a volatile journal, except for the last section on Node 22.16+.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { service } = require('./live-service.cjs');
const { address, sameAccount } = require('./live-policy.cjs');
const testnet = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const payer = '4inf4g36xDEQmjxDbbkqeHD2HNg9v7dohXUDH5S9en4Th53kxm';
const shop = '3ybJ66spZ2xdWF3avgxQb2meouYa7mpvMWNPmUnczU8FoF8cGB';
const tx = 'ab'.repeat(32);
const block = 'cd'.repeat(32);
const caps = { decimals: 6, per: '3000000', daily: '5000000', total: '8000000', count: 5 };
const profile = {
    name: 'Agent',
    payer,
    network: testnet,
    client: 'did:key:zTest',
    rules: { assets: { CCD: caps, EURX: { ...caps, decimals: 2 } }, recipients: [shop], expires: 0 },
};
const order = { order: 'one', origin: 'https://shop.example', payTo: shop, asset: 'CCD', amount: '2000000' };

async function main() {
    assert.equal(address(payer).length, 64);
    assert(!sameAccount(payer, shop));
    for (const bad of [payer.slice(0, -1), payer.slice(0, -1) + 'n', '', null, '0'.repeat(50)])
        assert.throws(() => address(bad), /invalid_address/);

    let time = Date.parse('2026-01-01T12:00:00Z');
    let disk = null;
    let broken = false;
    const open = () =>
        service({
            client: profile.client,
            now: () => time,
            load: () => JSON.parse(disk),
            save: (s) => {
                if (broken) throw new Error('disk');
                disk = JSON.stringify(s);
            },
        });
    let app = open();
    let auth;
    let epoch;
    const agent = (op, args = {}) => app.dispatch({ role: 'agent', op, args });
    const wallet = async (op, args = {}) => {
        const bound = ['configure', 'claim', 'signed', 'decline', 'revoke'].includes(op);
        const r = await app.dispatch({ role: 'wallet', op, auth, args: bound ? { epoch, ...args } : args });
        epoch = r.epoch;
        return r;
    };
    const pair = async () => {
        const r = await app.dispatch({ role: 'wallet', op: 'pair', args: { pin: app.pin } });
        ({ auth, epoch } = r);
        return r;
    };
    const status = async (id) => (await agent('payment_status', { id })).status;
    const pay = async (id, extra = {}) => {
        await wallet('claim', { id });
        return wallet('signed', { id, hash: tx, expiry: time + 600000, ...extra });
    };
    const spent = async (a = 'CCD') => (await wallet('status')).books[a].spent;

    // Nothing works before pairing, and an agent can never use a wallet operation.
    await assert.rejects(agent('propose_payment', order), /not_paired/);
    await assert.rejects(app.dispatch({ role: 'wallet', op: 'status', auth: undefined }), /unpaired/);
    await assert.rejects(app.dispatch({ role: 'wallet', op: 'pair', args: { pin: '1' } }), /invalid_code/);
    await pair();
    await assert.rejects(app.dispatch({ role: 'wallet', op: 'pair', args: { pin: app.pin } }), /start_again/);
    for (const change of [
        { network: 'ff'.repeat(32) },
        { client: 'other' },
        { payer: 'bad' },
        { extra: 1 },
        { rules: { ...profile.rules, assets: {} } },
        { rules: { ...profile.rules, recipients: [] } },
        { rules: { ...profile.rules, recipients: [payer] } },
        { rules: { ...profile.rules, assets: { CCD: { ...caps, decimals: 2 } } } },
        { rules: { ...profile.rules, assets: { CCD: { ...caps, per: '9000000' } } } },
        { rules: { ...profile.rules, assets: { __proto__x: caps } } },
    ])
        await assert.rejects(wallet('configure', { profile: { ...profile, ...change } }));
    await wallet('configure', { profile });
    for (const op of ['claim', 'signed', 'settle', 'configure', 'release', 'lock', 'revoke', 'status'])
        await assert.rejects(agent(op, { id: 'x' }));

    // Proposals: exact fields, limits, recipient, idempotency.
    for (const [change, code] of [
        [{ amount: '3000001' }, /over_limit/],
        [{ amount: '0' }, /invalid_units/],
        [{ amount: '1.5' }, /invalid_units/],
        [{ amount: 2000000 }, /invalid_units/],
        [{ payTo: payer }, /invalid_address/],
        [{ asset: 'constructor' }, /unsupported_asset/],
        [{ asset: '__proto__' }, /unsupported_asset/],
        [{ origin: 'http://shop.example' }, /invalid_merchant/],
        [{ memo: 'x' }, /invalid_input/],
    ])
        await assert.rejects(agent('propose_payment', { ...order, ...change }), code);
    const first = await agent('propose_payment', order);
    assert.equal(first.status, 'pending');
    assert.equal(first.simulation, false);
    assert.equal(first.network, 'testnet');
    assert.equal((await agent('propose_payment', order)).id, first.id);
    await assert.rejects(agent('propose_payment', { ...order, amount: '1' }), /order_conflict/);
    await assert.rejects(agent('propose_payment', { ...order, order: 'two' }), /review_pending/);

    // Reserve, record the hash, then settle only from a chain result.
    await assert.rejects(wallet('signed', { id: first.id, hash: tx, expiry: time + 1 }), /already_handled/);
    await wallet('claim', { id: first.id });
    assert.equal(await spent(), '2000000');
    await assert.rejects(wallet('claim', { id: first.id }), /already_handled/);
    await assert.rejects(agent('cancel_proposal', { id: first.id }), /already_handled/);
    await assert.rejects(wallet('settle', { id: first.id, outcome: 'finalized', block }), /already_handled/);
    await wallet('signed', { id: first.id, hash: tx, expiry: time + 600000 });
    await assert.rejects(wallet('release', { id: first.id }), /already_handled/);
    await assert.rejects(wallet('settle', { id: first.id, outcome: 'finalized', block: null }), /invalid_block/);
    await assert.rejects(wallet('settle', { id: first.id, outcome: 'paid', block }), /invalid_outcome/);
    await wallet('settle', { id: first.id, outcome: 'finalized', block });
    const paid = await agent('payment_status', { id: first.id });
    assert.deepEqual([paid.status, paid.transaction, paid.block], ['finalized', tx, block]);
    assert.equal((await agent('propose_payment', order)).status, 'finalized');

    // A rejected or never included payment returns its reservation. An unsigned one can be released.
    const second = await agent('propose_payment', { ...order, order: 'two' });
    await pay(second.id);
    await wallet('settle', { id: second.id, outcome: 'rejected', block });
    assert.equal(await spent(), '2000000');
    const third = await agent('propose_payment', { ...order, order: 'three' });
    await wallet('claim', { id: third.id });
    await wallet('release', { id: third.id });
    assert.equal(await status(third.id), 'failed');
    await assert.rejects(wallet('signed', { id: third.id, hash: tx, expiry: time + 1 }), /already_handled/);
    assert.equal(await spent(), '2000000');

    // A pause between approval and signing must stop the broadcast.
    const fourth = await agent('propose_payment', { ...order, order: 'four' });
    await wallet('claim', { id: fourth.id });
    await wallet('lock');
    await assert.rejects(wallet('signed', { id: fourth.id, hash: tx, expiry: time + 1 }), /already_handled/);
    await wallet('release', { id: fourth.id });
    await assert.rejects(agent('propose_payment', { ...order, order: 'five' }), /inactive/);
    await wallet('configure', { profile });

    // A sent payment survives a restart, a lost session and a new pairing.
    const sixth = await agent('propose_payment', { ...order, order: 'six' });
    await pay(sixth.id);
    app = open();
    await assert.rejects(wallet('status'), /unpaired/);
    const again = await pair();
    assert(again.grant.paused);
    assert.equal(again.orders.find((o) => o.id === sixth.id).status, 'submitted');
    await wallet('settle', { id: sixth.id, outcome: 'finalized', block });
    assert.equal(await spent(), '4000000');

    // Daily, lifetime and count limits, including the UTC rollover and edits.
    await wallet('configure', { profile });
    await assert.rejects(agent('propose_payment', { ...order, order: 'seven' }), /over_limit/);
    assert.equal((await agent('get_budget')).assets[0].leftToday, '1000000');
    time += 86400000;
    const eighth = await agent('propose_payment', { ...order, order: 'eight' });
    await wallet('decline', { id: eighth.id });
    assert.equal(await status(eighth.id), 'declined');
    const ninth = await agent('propose_payment', { ...order, order: 'nine' });
    time += 600001;
    await assert.rejects(wallet('claim', { id: ninth.id }), /already_handled/);
    assert.equal(await status(ninth.id), 'expired');
    const tenth = await agent('propose_payment', { ...order, order: 'ten', amount: '3000000' });
    await pay(tenth.id);
    await wallet('settle', { id: tenth.id, outcome: 'finalized', block });
    time += 86400000;
    await assert.rejects(agent('propose_payment', { ...order, order: 'eleven' }), /over_limit/);
    await wallet('configure', { profile });
    assert.equal(await spent(), '7000000');
    const token = await agent('propose_payment', { ...order, order: 'plt', asset: 'EURX', amount: '125' });
    assert.equal(token.decimals, 2);
    assert.equal((await agent('cancel_proposal', { id: token.id })).status, 'cancelled');

    // A stale window cannot act on a changed policy, and a disk failure stops everything.
    const old = epoch;
    await wallet('configure', { profile });
    epoch = old;
    await assert.rejects(wallet('configure', { profile }), /stale_review/);
    await wallet('status');
    const last = await agent('propose_payment', { ...order, order: 'disk', amount: '1' });
    broken = true;
    await assert.rejects(wallet('claim', { id: last.id }), /storage_failure/);
    broken = false;
    await assert.rejects(wallet('status'), /storage_failure/);
    app = open();
    await pair();
    assert.equal(await spent(), '7000000');
    await wallet('configure', { profile });
    await wallet('revoke');
    await assert.rejects(agent('get_budget'), /not_paired/);
    console.log('live policy ok');
    await processes();
}

/** Installer, SQLite, native frames and MCP in separate processes with a disposable home directory. */
async function processes() {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 16) || process.platform === 'win32') return;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-'));
    const env = { ...process.env, HOME: home };
    const script = require.resolve('./live.cjs');
    const id = 'a'.repeat(32);
    const children = [];
    try {
        assert.notEqual(spawnSync(process.execPath, [script, 'install', 'bad'], { env }).status, 0);
        assert.equal(spawnSync(process.execPath, [script, 'install', id], { env }).status, 0);
        const folder =
            process.platform === 'darwin' ? 'Library/Application Support/Google/Chrome' : '.config/google-chrome';
        const file = path.join(home, folder, 'NativeMessagingHosts/com.concordium.agent_wallet.json');
        const manifest = JSON.parse(fs.readFileSync(file));
        assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${id}/`]);
        const daemon = spawn(process.execPath, [script, 'start'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
        children.push(daemon);
        let pin;
        for await (const line of createInterface({ input: daemon.stderr }))
            if (line.includes('Enter this once')) {
                pin = line.split(' ').pop();
                break;
            }
        const native = (message, origin = manifest.allowed_origins[0]) => {
            const payload = Buffer.from(JSON.stringify(message));
            const size = Buffer.alloc(4);
            size.writeUInt32LE(payload.length);
            // An empty PATH matches a browser started from a desktop icon.
            const r = spawnSync(manifest.path, [origin], {
                env: { HOME: home, PATH: '' },
                input: Buffer.concat([size, payload]),
                timeout: 12000,
            });
            return r.status === 0 ? JSON.parse(r.stdout.subarray(4)) : undefined;
        };
        const { result } = native({ op: 'pair', args: { pin } });
        const configured = native({
            op: 'configure',
            auth: result.auth,
            args: { epoch: result.epoch, profile: { ...profile, client: result.client } },
        });
        assert(!configured.error, configured.error);
        assert.equal(native({ op: 'status' }, 'https://evil.example'), undefined);
        const mcp = spawn(process.execPath, [script, 'mcp'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
        children.push(mcp);
        const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
        const rpc = async (method, params, rpcId = 1) => {
            mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }) + '\n');
            return JSON.parse((await lines.next()).value).result;
        };
        await rpc('initialize', { protocolVersion: '2025-06-18' });
        mcp.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        assert.deepEqual(
            (await rpc('tools/list')).tools.map((t) => t.name),
            ['get_budget', 'propose_payment', 'payment_status', 'cancel_proposal']
        );
        const r = await rpc('tools/call', { name: 'propose_payment', arguments: order });
        assert.equal(JSON.parse(r.content[0].text).status, 'pending');
        console.log('live transport ok');
    } finally {
        for (const child of children) {
            if (child.exitCode === null) {
                const done = once(child, 'exit');
                child.kill();
                await done;
            }
        }
        fs.rmSync(home, { recursive: true, force: true });
    }
}
main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
