// Loads the wallet's signing code the way the page does (plain scripts on one global) and runs it on offline cases.
// Used by make-vectors.cjs (to freeze the signed hex) and by ../signing-ecdsa.test.cjs (to compare against it).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

// Source of one top-level function, found by matching braces from its declaration.
function functionSource(source, name) {
    const start = source.indexOf(`function ${name}(`);
    if (start === -1) throw new Error(`${name} not found`);
    let depth = 0;
    let end = source.indexOf('{', start);
    for (; end < source.length; end++) {
        if (source[end] === '{') depth++;
        if (source[end] === '}') depth--;
        if (depth === 0) break;
    }
    return source.slice(start, end + 1);
}

// A page-like global with the signing bundles, util.bitcore.js and the app's signing functions.
// keys: address -> WIF, utxos: address -> [{txid, vout, value}], prevTxs: txid -> hex.
function loadRealm({ keys, utxos, prevTxs }) {
    const ctx = vm.createContext({ console, setTimeout, clearTimeout, crypto: globalThis.crypto, TextEncoder, TextDecoder });
    ctx.window = ctx;
    ctx.self = ctx;
    const scripts = ['js/buffer.min.js', 'js/bitcoinjs-lib.min.js', 'js/bitcore-lib.min.js', 'js/bitcore-message.min.js', 'js/bitcoinjs6.min.js'];
    // Stand-ins for page globals that util.bitcore.js and signTransaction expect.
    ctx.async = {
        forEachOf(list, iterator, done) {
            let i = 0;
            const next = (err) => {
                if (err) return done(err);
                if (i >= list.length) return done();
                const idx = i++;
                iterator(list[idx], idx, next);
            };
            next();
        },
        nextTick(fn) { fn(); },
    };
    ctx.checkArgType = () => {};
    ctx.checkArgsType = () => {};
    ctx.checkDonate = (network, source, destination, unsignedTx) => unsignedTx;
    ctx.isHardwareWallet = () => false;
    ctx.FWTaproot = { isTaprootAddress: () => false };
    ctx.getPrivateKey = (network, address) => keys[address];
    ctx.getUTXOs = (network, address, callback) => callback(utxos[address] || []);
    ctx.getTx = (network, txid, callback) => callback({ hex: prevTxs[txid] });
    for (const rel of scripts) vm.runInContext(read(rel), ctx, { filename: rel });
    vm.runInContext(read('js/util.bitcore.js'), ctx, { filename: 'js/util.bitcore.js' });
    if (fs.existsSync(path.join(ROOT, 'js', 'util.signer.js')))
        vm.runInContext(read('js/util.signer.js'), ctx, { filename: 'js/util.signer.js' });
    const app = read('js/freewallet-desktop.js');
    const fns = ['isBech32', 'signTransaction', 'signP2SHTransaction'].map((n) => functionSource(app, n)).join('\n');
    vm.runInContext('var bc = bitcore;\n' + fns, ctx, { filename: 'js/freewallet-desktop.js (signing functions)' });
    return ctx;
}

// Offline cases: throwaway keys derived from fixed labels, fake prevouts that exist on no network.
// Compiled inside the realm (see signAll) so the arrays it hands to the bundles belong to that realm.
function buildCases(L, sha256) {
    const B = L.Buffer;
    const keys = {};
    const utxos = {};
    const prevTxs = {};
    const cases = [];
    const net = (name) => L.networks[name === 'testnet' ? 'testnet' : 'bitcoin'];

    function key(label, network, compressed = true) {
        const kp = L.ECPair.fromPrivateKey(B.from(sha256('freewallet signing test key ' + label)), { network: net(network), compressed });
        const pubkey = B.from(kp.publicKey);
        const k = {
            pubkey,
            p2pkh: L.payments.p2pkh({ pubkey, network: net(network) }),
            p2wpkh: compressed ? L.payments.p2wpkh({ pubkey, network: net(network) }) : null,
        };
        keys[k.p2pkh.address] = kp.toWIF();
        if (k.p2wpkh) keys[k.p2wpkh.address] = kp.toWIF();
        return k;
    }
    // A fake parent transaction with the given outputs; returns its txid.
    function parent(label, outputs) {
        const tx = new L.Transaction();
        tx.version = 1;
        tx.addInput(B.from(sha256('freewallet signing test parent ' + label)), 0, 0xffffffff, B.alloc(0));
        outputs.forEach((o) => tx.addOutput(o.script, o.value));
        prevTxs[tx.getId()] = tx.toHex();
        return tx.getId();
    }
    function unsigned(inputs, outputs, scripts = []) {
        const tx = new L.Transaction();
        tx.version = 2;
        inputs.forEach((i, n) => tx.addInput(B.from(i.txid, 'hex').reverse(), i.vout, 0xffffffff, scripts[n] || B.alloc(0)));
        outputs.forEach((o) => tx.addOutput(o.script, o.value));
        return tx.toHex();
    }
    const opReturn = (label) => L.script.compile([L.opcodes.OP_RETURN, B.from(sha256(label))]);
    // bitcore only signs a bare multisig output whose public keys are in sorted order
    const multisig = (pubkeys) => L.script.compile([L.opcodes.OP_1, ...pubkeys.slice().sort(B.compare), L.opcodes.OP_1 + pubkeys.length - 1, L.opcodes.OP_CHECKMULTISIG]);
    const fakePubkey = (label) => B.concat([B.from([0x02]), B.from(sha256('freewallet signing test data ' + label))]);
    function add(id, fn, network, source, destination, unsignedHex, spends) {
        if (spends) utxos[source] = (utxos[source] || []).concat(spends);
        cases.push({ id, fn, network, source, destination, unsignedHex });
    }

    const a = key('a', 'mainnet');
    const b = key('b', 'mainnet');
    const u = key('uncompressed', 'mainnet', false);
    const t = key('t', 'testnet');
    const t2 = key('t2', 'testnet');
    const pay = (k, value) => ({ script: k.p2pkh.output, value });
    const payW = (k, value) => ({ script: k.p2wpkh.output, value });

    // Legacy (bitcore) path
    let p = parent('legacy-1', [pay(a, 100000)]);
    add('legacy-p2pkh-one-input', 'signTransaction', 'mainnet', a.p2pkh.address, [b.p2pkh.address],
        unsigned([{ txid: p, vout: 0 }], [pay(b, 60000), pay(a, 39000)]));

    const p1 = parent('legacy-3a', [pay(a, 20000)]);
    const p2 = parent('legacy-3b', [pay(b, 1), pay(a, 30000)]);
    const p3 = parent('legacy-3c', [pay(a, 40000), pay(a, 50000)]);
    add('legacy-p2pkh-four-inputs-three-parents', 'signTransaction', 'mainnet', a.p2pkh.address, [b.p2pkh.address],
        unsigned([{ txid: p1, vout: 0 }, { txid: p2, vout: 1 }, { txid: p3, vout: 0 }, { txid: p3, vout: 1 }], [pay(b, 130000), pay(a, 9000)]));

    p = parent('legacy-uncompressed', [pay(u, 70000)]);
    add('legacy-p2pkh-uncompressed-key', 'signTransaction', 'mainnet', u.p2pkh.address, [a.p2pkh.address],
        unsigned([{ txid: p, vout: 0 }], [pay(a, 69000)]));

    p = parent('legacy-testnet', [pay(t, 80000)]);
    add('legacy-p2pkh-testnet', 'signTransaction', 'testnet', t.p2pkh.address, [t2.p2pkh.address],
        unsigned([{ txid: p, vout: 0 }], [pay(t2, 50000), pay(t, 29000)]));

    p = parent('legacy-data', [pay(a, 90000)]);
    add('legacy-p2pkh-with-op-return', 'signTransaction', 'mainnet', a.p2pkh.address, [b.p2pkh.address],
        unsigned([{ txid: p, vout: 0 }], [pay(b, 546), { script: opReturn('counterparty data'), value: 0 }, pay(a, 88000)]));

    p = parent('legacy-multisig', [{ script: multisig([a.pubkey, fakePubkey('1'), fakePubkey('2')]), value: 7800 }, pay(a, 60000)]);
    add('legacy-bare-multisig-and-p2pkh-inputs', 'signTransaction', 'mainnet', a.p2pkh.address, [b.p2pkh.address],
        unsigned([{ txid: p, vout: 0 }, { txid: p, vout: 1 }], [pay(b, 66000)]));

    // Segwit (bitcoinjs-lib v4 TransactionBuilder) path
    p = parent('segwit-1', [payW(a, 100000)]);
    add('segwit-p2wpkh-one-input', 'signTransaction', 'mainnet', a.p2wpkh.address, [b.p2wpkh.address],
        unsigned([{ txid: p, vout: 0 }], [payW(b, 60000), payW(a, 39000)]), [{ txid: p, vout: 0, value: 100000 }]);

    const w = key('w', 'mainnet');
    const q1 = parent('segwit-2a', [payW(w, 15000)]);
    const q2 = parent('segwit-2b', [pay(b, 5), payW(w, 25000)]);
    add('segwit-p2wpkh-two-inputs', 'signTransaction', 'mainnet', w.p2wpkh.address, [a.p2pkh.address],
        unsigned([{ txid: q1, vout: 0 }, { txid: q2, vout: 1 }], [pay(a, 30000), { script: opReturn('segwit data'), value: 0 }, payW(w, 9000)]),
        [{ txid: q1, vout: 0, value: 15000 }, { txid: q2, vout: 1, value: 25000 }]);

    const l = key('legacy-to-bech32', 'mainnet');
    p = parent('mixed-1', [pay(l, 100000)]);
    add('p2pkh-source-bech32-destination', 'signTransaction', 'mainnet', l.p2pkh.address, [b.p2wpkh.address],
        unsigned([{ txid: p, vout: 0 }], [payW(b, 60000), pay(l, 39000)]), [{ txid: p, vout: 0, value: 100000 }]);

    p = parent('segwit-testnet', [payW(t, 100000)]);
    add('segwit-p2wpkh-testnet', 'signTransaction', 'testnet', t.p2wpkh.address, [t2.p2wpkh.address],
        unsigned([{ txid: p, vout: 0 }], [payW(t2, 60000), payW(t, 39000)]), [{ txid: p, vout: 0, value: 100000 }]);

    // Second half of a two-part P2SH data transaction: each input script starts with the redeem script
    const redeem = (label, k) => L.script.compile([B.from(sha256('p2sh data ' + label)), L.opcodes.OP_DROP, k.pubkey, L.opcodes.OP_CHECKSIGVERIFY, L.opcodes.OP_1]);
    const r1 = redeem('1', a);
    const r2 = redeem('2', a);
    p = parent('p2sh', [{ script: L.payments.p2sh({ redeem: { output: r1 } }).output, value: 5000 }, { script: L.payments.p2sh({ redeem: { output: r2 } }).output, value: 5000 }]);
    add('p2sh-data-two-inputs', 'signP2SHTransaction', 'mainnet', a.p2pkh.address, [b.p2pkh.address],
        unsigned([{ txid: p, vout: 0 }, { txid: p, vout: 1 }], [{ script: opReturn('p2sh'), value: 0 }, pay(a, 8000)], [L.script.compile([r1]), L.script.compile([r2])]));
    p = parent('p2sh-testnet', [{ script: L.payments.p2sh({ redeem: { output: redeem('3', t) }, network: net('testnet') }).output, value: 5000 }]);
    add('p2sh-data-testnet', 'signP2SHTransaction', 'testnet', t.p2pkh.address, [t2.p2pkh.address],
        unsigned([{ txid: p, vout: 0 }], [pay(t, 4000)], [L.script.compile([redeem('3', t)])]));

    return { keys, utxos, prevTxs, cases };
}

// Signs every case with the code in this checkout. prepare(ctx) runs once the realm is loaded, before any signing.
function signAll(prepare) {
    const world = { keys: {}, utxos: {}, prevTxs: {} };
    const ctx = loadRealm(world);
    if (prepare) prepare(ctx);
    const built = vm.runInContext('(' + buildCases.toString() + ')', ctx)(ctx.bitcoinjs6, sha256);
    Object.assign(world.keys, built.keys);
    Object.assign(world.utxos, built.utxos);
    Object.assign(world.prevTxs, built.prevTxs);
    const signed = {};
    for (const c of built.cases) {
        let result;
        // The app sets NETWORK when the wallet's network is chosen; signP2SHTransaction relies on it.
        ctx.NETWORK = ctx.bitcore.Networks[c.network === 'testnet' ? 'testnet' : 'livenet'];
        ctx[c.fn](c.network, c.source, c.destination, c.unsignedHex, (hex) => { result = hex; });
        if (typeof result !== 'string') throw new Error(`${c.id}: no signed transaction (${result})`);
        signed[c.id] = result;
    }
    return { ctx, world: built, signed };
}

module.exports = { ROOT, sha256, loadRealm, buildCases, signAll };
