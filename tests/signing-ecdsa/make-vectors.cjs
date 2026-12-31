// Freezes the signed hex of every case in realm.cjs as vectors.json.
// Run on a checkout whose signing is known good; the test then holds later code to those bytes.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ROOT, signAll } = require('./realm.cjs');

const { signed } = signAll();
const commit = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const out = { note: 'Signed by the code at `commit` (bitcore-lib and bitcoinjs-lib v4 doing the ECDSA). Fake prevouts and throwaway keys; nothing here exists on any network.', commit, signed };
fs.writeFileSync(path.join(__dirname, 'vectors.json'), JSON.stringify(out, null, 2) + '\n');
console.log(`${Object.keys(signed).length} vectors written at ${commit.slice(0, 7)}`);
