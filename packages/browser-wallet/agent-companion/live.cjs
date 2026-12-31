#!/usr/bin/env node
// Companion for real payments on Mainnet or Testnet. Node 22.16 or newer, no dependencies.
//   node live.cjs install <extension id> [chrome|chromium|brave|edge]
//   node live.cjs start
//   node live.cjs mcp            started by your agent
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runtime } = require('./runtime.cjs');
const { service } = require('./live-service.cjs');
const { requireThat } = require('./policy.cjs');
const name = 'com.concordium.agent_wallet';
const directory = '.concordium-agent-wallet';
const byId = (method, description) => ({
    name: method,
    description,
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'string', maxLength: 40 } },
        required: ['id'],
    },
});
const tools = [
    {
        name: 'get_budget',
        description:
            'Read the network, the assets with their decimals and the remaining limits. Call this before proposing a payment.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    },
    {
        name: 'propose_payment',
        description:
            'Ask the wallet owner to approve a REAL payment. Nothing is sent until the owner approves it in the wallet. ' +
            'Amount in atomic units, so 1 CCD is "1000000". Reuse the same order ID when retrying the same purchase.',
        inputSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
                order: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
                origin: { type: 'string', maxLength: 255, description: 'HTTPS origin of the merchant' },
                payTo: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{50}$', description: 'Concordium account' },
                asset: { type: 'string', maxLength: 128, description: 'CCD or a protocol-level token ID' },
                amount: { type: 'string', pattern: '^[1-9][0-9]{0,19}$' },
            },
            required: ['order', 'origin', 'payTo', 'asset', 'amount'],
        },
    },
    byId(
        'payment_status',
        'Read an order. Only "finalized" means paid. "submitted" is not final. Never pay again while an order is pending, approved or submitted.'
    ),
    byId('cancel_proposal', 'Withdraw a proposal that the owner has not approved yet.'),
];
const launcher = path.join(os.homedir(), directory, process.platform === 'win32' ? 'agent-wallet.bat' : 'agent-wallet');
const { start, main } = runtime({
    directory,
    pipeName: 'concordium-agent-wallet',
    name,
    description: 'Concordium agent wallet companion',
    server: { name: 'concordium-agent-wallet', version: '0.1.0' },
    instructions:
        'Real payments. The owner approves each one in the Concordium wallet. Never ask for a seed phrase, passcode, private key or pairing code.',
    banner: 'LIVE payments. Every payment needs your approval in the wallet.',
    host: launcher,
    tools,
    service,
});

const hostFolders = {
    linux: {
        chrome: '.config/google-chrome',
        chromium: '.config/chromium',
        brave: '.config/BraveSoftware/Brave-Browser',
        edge: '.config/microsoft-edge',
    },
    darwin: {
        chrome: 'Library/Application Support/Google/Chrome',
        chromium: 'Library/Application Support/Chromium',
        brave: 'Library/Application Support/BraveSoftware/Brave-Browser',
        edge: 'Library/Application Support/Microsoft Edge',
    },
};
const registryKeys = {
    chrome: 'Google\\Chrome',
    chromium: 'Chromium',
    brave: 'BraveSoftware\\Brave-Browser',
    edge: 'Microsoft\\Edge',
};
/** Register the native host for one extension ID. Browsers do not inherit a shell PATH, so pin this Node. */
function install(id, browser = 'chrome') {
    requireThat(/^[a-p]{32}$/.test(id), 'invalid_extension_id');
    requireThat(Object.hasOwn(registryKeys, browser), 'unknown_browser');
    const home = path.dirname(launcher);
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const windows = process.platform === 'win32';
    const quote = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
    fs.writeFileSync(
        launcher,
        windows
            ? `@echo off\r\n"${process.execPath}" "${__filename}" %*\r\n`
            : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(__filename)} "$@"\n`,
        { mode: 0o700 }
    );
    fs.chmodSync(launcher, 0o700);
    const manifest = JSON.stringify(
        {
            name,
            description: 'Concordium agent wallet companion',
            path: launcher,
            type: 'stdio',
            allowed_origins: ['chrome-extension://' + id + '/'],
        },
        null,
        2
    );
    let file = path.join(home, name + '.json');
    if (windows) {
        fs.writeFileSync(file, manifest);
        const key = `HKCU\\Software\\${registryKeys[browser]}\\NativeMessagingHosts\\${name}`;
        const result = spawnSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', file, '/f']);
        requireThat(result.status === 0, 'registry_write_failed');
    } else {
        const folder = hostFolders[process.platform]?.[browser];
        requireThat(folder, 'unsupported_platform');
        const hosts = path.join(os.homedir(), folder, 'NativeMessagingHosts');
        fs.mkdirSync(hosts, { recursive: true });
        file = path.join(hosts, name + '.json');
        fs.writeFileSync(file, manifest);
    }
    console.log(`Installed for ${browser}: ${file}`);
    console.log('\nStart the companion and keep it running:\n');
    console.log(`  node "${__filename}" start`);
    console.log('\nConnect your agent. Claude Code:\n');
    console.log(`  claude mcp add concordium-agent-wallet -- node "${__filename}" mcp`);
    console.log('\nAny other MCP client with stdio support:\n');
    console.log(
        JSON.stringify(
            { mcpServers: { 'concordium-agent-wallet': { command: process.execPath, args: [__filename, 'mcp'] } } },
            null,
            2
        )
    );
}
module.exports = { start, tools };
if (require.main === module) {
    const [mode, ...rest] = process.argv.slice(2);
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 16)) {
        console.error('Node 22.16 or newer is required. This is ' + process.version + '.');
        process.exitCode = 1;
    } else if (!mode || mode === 'help') {
        console.log('Usage: node live.cjs install <extension id> [chrome|chromium|brave|edge] | start | mcp');
    } else {
        Promise.resolve()
            .then(() => (mode === 'install' ? install(...rest) : main(mode, ...rest)))
            .catch((e) => {
                console.error(/^[a-z_]{1,48}$/.test(e.message) ? e.message : 'companion_unavailable');
                process.exitCode = 1;
            });
    }
}
