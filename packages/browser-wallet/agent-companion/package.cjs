#!/usr/bin/env node
// Assemble the standalone test build from a production build of the wallet:
//   yarn build:prod && node agent-companion/package.cjs <output directory>
// It gets its own name and icon so nobody mistakes it for the released wallet.
const fs = require('node:fs');
const path = require('node:path');

const out = process.argv[2] && path.resolve(process.argv[2]);
if (!out || fs.existsSync(out)) {
    console.error('Usage: node package.cjs <new output directory>');
    process.exit(1);
}
const dist = path.join(__dirname, '..', 'dist');
const extension = path.join(out, 'extension');
const companion = path.join(out, 'agent-companion');
fs.mkdirSync(companion, { recursive: true });
fs.cpSync(dist, extension, { recursive: true });

const file = path.join(extension, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
if (/simulation|development/i.test(manifest.name)) throw new Error('Use a production build');
manifest.name = 'Concordium Agent Wallet (test build)';
manifest.short_name = 'Agent Wallet';
manifest.description = 'Independent test build of the Concordium Browser Wallet with agent payments. Not a Concordium release.';
for (const size of Object.keys(manifest.icons)) {
    fs.copyFileSync(path.join(__dirname, 'brand', `${size}.png`), path.join(extension, manifest.icons[size]));
}
fs.writeFileSync(file, JSON.stringify(manifest, null, 2));

for (const name of ['live', 'live-policy', 'live-service', 'live-verify', 'runtime', 'policy']) {
    fs.copyFileSync(path.join(__dirname, `${name}.cjs`), path.join(companion, `${name}.cjs`));
}
fs.copyFileSync(path.join(__dirname, 'INSTALL.md'), path.join(out, 'README.md'));
fs.copyFileSync(path.join(__dirname, '..', '..', '..', 'LICENSE'), path.join(out, 'LICENSE'));
console.log(out);
