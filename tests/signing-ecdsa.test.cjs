// Legacy, segwit and P2SH-data transaction signing must produce the bytes frozen in signing-ecdsa/vectors.json
// (signed by bitcore-lib and bitcoinjs-lib v4 before js/util.signer.js existed), with the ECDSA done by bitcoinjs6.ecc.
// Run: node --test tests/signing-ecdsa.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { sha256, signAll } = require('./signing-ecdsa/realm.cjs');
const vectors = require('./signing-ecdsa/vectors.json');

// Count calls into each library's ECDSA entry point while the cases are signed.
const calls = { noble: 0, bitcore: 0, v4: 0 };
const run = signAll((ctx) => {
    const ecc = ctx.bitcoinjs6.ecc;
    const nobleSign = ecc.sign;
    ecc.sign = function () { calls.noble++; return nobleSign.apply(this, arguments); };
    const ECDSA = ctx.bitcore.crypto.ECDSA.prototype;
    const bitcoreSign = ECDSA.sign;
    ECDSA.sign = function () { calls.bitcore++; return bitcoreSign.apply(this, arguments); };
    const fromWIF = ctx.bitcoinjs.ECPair.fromWIF;
    ctx.bitcoinjs.ECPair.fromWIF = function () { calls.v4++; return fromWIF.apply(this, arguments); };
});

test('the case list and the frozen vectors name the same cases', () => {
    assert.deepEqual(Object.keys(run.signed).sort(), Object.keys(vectors.signed).sort());
    assert.ok(Object.keys(vectors.signed).length >= 12);
});

for (const id of Object.keys(vectors.signed)) {
    test(`${id}: signed transaction matches the frozen bytes`, () => {
        assert.equal(run.signed[id], vectors.signed[id]);
    });
}

test('every input is signed through bitcoinjs6.ecc and none through the older bundles', () => {
    const L = run.ctx.bitcoinjs6;
    const inputs = run.world.cases.reduce((n, c) => n + L.Transaction.fromHex(c.unsignedHex).ins.length, 0);
    assert.equal(calls.noble, inputs);
    assert.equal(calls.bitcore, 0);
    assert.equal(calls.v4, 0);
});

test('FWSigner.signHash equals bitcore-lib and bitcoinjs-lib v4 on 300 key and hash pairs', () => {
    const { ctx } = run;
    const PageBuffer = vm.runInContext('buffer.Buffer', ctx);
    const hex = (b) => ctx.bitcoinjs6.Buffer.from(b).toString('hex');
    for (let i = 0; i < 300; i++) {
        const priv = sha256('freewallet signing parity key ' + i);
        const hash = sha256('freewallet signing parity hash ' + i);
        if (i % 50 === 7) hash.fill(0, 0, 3);
        if (i % 50 === 8) priv.fill(0, 0, 2);
        // bitcoinjs-lib v4 signs the hash as given
        const v4 = ctx.bitcoinjs.ECPair.fromPrivateKey(PageBuffer.from(priv)).sign(PageBuffer.from(hash));
        assert.equal(hex(ctx.FWSigner.signHash(hash, priv)), hex(v4), `v4 pair ${i}`);
        // bitcore-lib's transaction signing reads the hash as a little-endian number
        const sig = ctx.bitcore.crypto.ECDSA.sign(new ctx.bitcore.deps.Buffer(hash.toString('hex'), 'hex'), new ctx.bitcore.PrivateKey(priv.toString('hex')), 'little');
        const reversed = Buffer.from(hash).reverse();
        assert.equal(hex(ctx.FWSigner.signHash(reversed, priv)), sig.r.toBuffer({ size: 32 }).toString('hex') + sig.s.toBuffer({ size: 32 }).toString('hex'), `bitcore pair ${i}`);
    }
});
