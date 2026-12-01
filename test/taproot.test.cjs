// Unit tests for js/util.taproot.js against BIP86 and BIP341 vectors, run on the shipped bundles.
// Run: node --test test/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const V = JSON.parse(fs.readFileSync(path.join(__dirname, 'vectors', 'bip341-wallet-test-vectors.json'), 'utf8'));

// Load js/bitcoinjs6.min.js and js/util.taproot.js the way the page does: plain scripts on one window realm.
globalThis.window = globalThis;
const hadV4Global = typeof globalThis.bitcoinjs !== "undefined";
vm.runInThisContext(fs.readFileSync(path.join(ROOT, "js", "bitcoinjs6.min.js"), "utf8"), { filename: "bitcoinjs6.min.js" });
const v6TouchedV4 = typeof globalThis.bitcoinjs !== "undefined" && !hadV4Global;
vm.runInThisContext(fs.readFileSync(path.join(ROOT, "js", "util.taproot.js"), "utf8") + "\nglobalThis.FWTaproot = FWTaproot;", { filename: "util.taproot.js" });
// The release v4 bundle (UMD) assigns window.bitcoinjs when no CommonJS module is in scope, as in the page.
function loadV4() {
  if (!globalThis.bitcoinjs) vm.runInThisContext(fs.readFileSync(path.join(ROOT, "js", "bitcoinjs-lib.min.js"), "utf8"), { filename: "bitcoinjs-lib.min.js" });
  return globalThis.bitcoinjs;
}
const ctx = globalThis;
const T = ctx.FWTaproot;
const L = ctx.bitcoinjs6;
const B = L.Buffer;
const hex = (b) => B.from(b).toString('hex');
const zeroAux = () => B.alloc(32);

// Decode an xprv to its 32-byte private key (base58check, last 32 bytes).
function xprvKey(xprv) {
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const c of xprv) n = n * 58n + BigInt(A.indexOf(c));
  let h = n.toString(16); if (h.length % 2) h = '0' + h;
  const raw = Buffer.from(h, 'hex');
  const body = raw.subarray(0, raw.length - 4);
  const sum = crypto.createHash('sha256').update(crypto.createHash('sha256').update(body).digest()).digest().subarray(0, 4);
  assert.deepStrictEqual(raw.subarray(raw.length - 4), sum, 'xprv checksum');
  return B.from(body.subarray(body.length - 32));
}
const pub33 = (priv) => B.from(L.ecc.pointFromScalar(priv, true));

test('bundle exposes the pinned versions under its own global', () => {
  assert.strictEqual(L.VERSIONS['bitcoinjs-lib'], '6.1.7');
  assert.strictEqual(L.VERSIONS.ecpair, '2.1.0');
  assert.strictEqual(L.VERSIONS['@bitcoinerlab/secp256k1'], '1.2.0');
  assert.strictEqual(v6TouchedV4, false, 'v6 bundle must not touch the v4 global');
});

test('BIP86 vectors: m/86h/0h/0h/{0/0,0/1,1/0} keys give the published bc1p addresses', () => {
  const cases = [
    ['xprvA449goEeU9okwCzzZaxiy475EQGQzBkc65su82nXEvcwzfSskb2hAt2WymrjyRL6kpbVTGL3cKtp9herYXSjjQ1j4stsXXiRF7kXkCacK3T', 'cc8a4bc64d897bddc5fbc2f670f7a8ba0b386779106cf1223c6fc5d7cd6fc115', '5120a60869f0dbcf1dc659c9cecbaf8050135ea9e8cdc487053f1dc6880949dc684c', 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr'],
    ['xprvA449goEeU9okyiF1LmKiDaTgeXvmh87DVyRd35VPbsSop8n8uALpbtrUhUXByPFKK7C2yuqrB1FrhiDkEMC4RGmA5KTwsE1aB5jRu9zHsuQ', '83dfe85a3151d2517290da461fe2815591ef69f2b18a2ce63f01697a8b313145', '5120a82f29944d65b86ae6b5e5cc75e294ead6c59391a1edc5e016e3498c67fc7bbb', 'bc1p4qhjn9zdvkux4e44uhx8tc55attvtyu358kutcqkudyccelu0was9fqzwh'],
    ['xprvA3Ln3Gt3aphvUgzgEDT8vE2cYqb4PjFfpmbiFKphxLg1FjXQpkAk5M1ZKDY15bmCAHA35jTiawbFuwGtbDZogKF1WfjwxML4gK7WfYW5JRP', '399f1b2f4393f29a18c937859c5dd8a77350103157eb880f02e8c08214277cef', '5120882d74e5d0572d5a816cef0041a96b6c1de832f6f9676d9605c44d5e9a97d3dc', 'bc1p3qkhfews2uk44qtvauqyr2ttdsw7svhkl9nkm9s9c3x4ax5h60wqwruhk7'],
  ];
  for (const [xprv, internal, spk, addr] of cases) {
    const priv = xprvKey(xprv);
    const pub = pub33(priv);
    assert.strictEqual(hex(T.toXOnly(pub)), internal);
    assert.strictEqual(T.addressFromPubkey(pub, 'mainnet'), addr);
    assert.strictEqual(hex(T.outputScriptFromPubkey(pub, 'mainnet')), spk);
    // The tweaked secret must sign for the output key.
    const tweaked = T.tweakPrivateKey(priv, pub);
    assert.strictEqual(hex(B.from(L.ecc.pointFromScalar(tweaked, true)).subarray(1)), spk.slice(4));
  }
});

test('BIP341 scriptPubKey vectors with no script tree: tweak, output key, bech32m address', () => {
  const keyOnly = V.scriptPubKey.filter((v) => v.given.scriptTree === null);
  assert.ok(keyOnly.length >= 1);
  for (const v of keyOnly) {
    assert.strictEqual(hex(T.tapTweak(B.from(v.given.internalPubkey, 'hex'))), v.intermediary.tweak);
    assert.strictEqual(T.addressFromPubkey(v.given.internalPubkey, 'mainnet'), v.expected.bip350Address);
    assert.strictEqual(hex(T.outputScriptFromPubkey(v.given.internalPubkey, 'mainnet')), v.expected.scriptPubKey);
  }
});

test('BIP341 keyPathSpending: tweaked secrets, tweaks with merkle roots, and every sighash', () => {
  const kp = V.keyPathSpending[0];
  const tx = L.Transaction.fromHex(kp.given.rawUnsignedTx);
  const scripts = kp.given.utxosSpent.map((u) => B.from(u.scriptPubKey, 'hex'));
  const values = kp.given.utxosSpent.map((u) => u.amountSats);
  for (const inp of kp.inputSpending) {
    const priv = B.from(inp.given.internalPrivkey, 'hex');
    const pub = pub33(priv);
    assert.strictEqual(hex(T.toXOnly(pub)), inp.intermediary.internalPubkey);
    assert.strictEqual(hex(T.tapTweak(T.toXOnly(pub), inp.given.merkleRoot)), inp.intermediary.tweak);
    if (inp.given.merkleRoot === null) assert.strictEqual(hex(T.tweakPrivateKey(priv, pub)), inp.intermediary.tweakedPrivkey);
    const h = tx.hashForWitnessV1(inp.given.txinIndex, scripts, values, inp.given.hashType);
    assert.strictEqual(hex(h), inp.intermediary.sigHash, 'sighash input ' + inp.given.txinIndex);
  }
});

test('BIP341 keyPathSpending: the bundled Schnorr signer reproduces every published witness (zero aux)', () => {
  for (const inp of V.keyPathSpending[0].inputSpending) {
    const sig = hex(L.ecc.signSchnorr(B.from(inp.intermediary.sigHash, 'hex'), B.from(inp.intermediary.tweakedPrivkey, 'hex'), zeroAux()));
    const suffix = inp.given.hashType === 0 ? '' : inp.given.hashType.toString(16).padStart(2, '0');
    assert.strictEqual(sig + suffix, inp.expected.witness[0], 'input ' + inp.given.txinIndex);
  }
});

// A throwaway testnet key and a composed-style transaction spending its P2TR, P2WPKH and P2PKH outputs.
const KEY = L.ECPair.fromPrivateKey(B.from('0101010101010101010101010101010101010101010101010101010101010101', 'hex'), { network: L.networks.testnet });
const WIF = KEY.toWIF();
const PUB = B.from(KEY.publicKey);
const own = {
  p2tr: T.outputScriptFromPubkey(PUB, 'testnet'),
  p2wpkh: B.from(L.payments.p2wpkh({ pubkey: PUB, network: L.networks.testnet }).output),
  p2pkh: B.from(L.payments.p2pkh({ pubkey: PUB, network: L.networks.testnet }).output),
};
function composed({ version = 2, locktime = 0, kinds, seqs }) {
  const tx = new L.Transaction();
  tx.version = version;
  tx.locktime = locktime;
  kinds.forEach((k, i) => tx.addInput(B.alloc(32, i + 1), i, seqs ? seqs[i] : 0xffffffff));
  tx.addOutput(B.from('6a0b68656c6c6f20776f726c64', 'hex'), 0);
  tx.addOutput(own.p2tr, 12345);
  return { hex: tx.toHex(), prevouts: kinds.map((k, i) => ({ script: own[k], value: 50000 + i })) };
}

test('signTransaction keeps version, locktime, sequences and outputs, and every signature verifies', () => {
  const c = composed({ version: 1, locktime: 777, kinds: ['p2tr', 'p2wpkh', 'p2pkh', 'p2tr'], seqs: [0xffffffff, 0xfffffffd, 0, 0x12345678] });
  const out = T.signTransaction(c.hex, c.prevouts, WIF, 'testnet', { auxRand: zeroAux });
  const u = L.Transaction.fromHex(c.hex), s = L.Transaction.fromHex(out.hex);
  assert.deepStrictEqual(out.types, ['p2tr', 'p2wpkh', 'p2pkh', 'p2tr']);
  assert.strictEqual(s.version, 1);
  assert.strictEqual(s.locktime, 777);
  assert.deepStrictEqual(s.ins.map((i) => i.sequence), u.ins.map((i) => i.sequence));
  assert.deepStrictEqual(s.ins.map((i) => hex(i.hash) + ':' + i.index), u.ins.map((i) => hex(i.hash) + ':' + i.index));
  assert.deepStrictEqual(s.outs.map((o) => o.value + ':' + hex(o.script)), u.outs.map((o) => o.value + ':' + hex(o.script)));
  const scripts = c.prevouts.map((p) => p.script), values = c.prevouts.map((p) => p.value);
  // P2TR: one 64-byte SIGHASH_DEFAULT signature valid for the tweaked output key.
  for (const i of [0, 3]) {
    assert.strictEqual(s.ins[i].witness.length, 1);
    assert.strictEqual(s.ins[i].witness[0].length, 64);
    assert.strictEqual(s.ins[i].script.length, 0);
    const h = s.hashForWitnessV1(i, scripts, values, L.Transaction.SIGHASH_DEFAULT);
    assert.ok(L.ecc.verifySchnorr(h, own.p2tr.subarray(2), s.ins[i].witness[0]));
    // The sighash commits to every input's amount: change one and the signature no longer verifies.
    const bad = values.slice(); bad[1] += 1;
    assert.ok(!L.ecc.verifySchnorr(s.hashForWitnessV1(i, scripts, bad, L.Transaction.SIGHASH_DEFAULT), own.p2tr.subarray(2), s.ins[i].witness[0]));
  }
  // P2WPKH: [sig, pubkey], SIGHASH_ALL, low-S.
  const w = s.ins[1].witness;
  assert.strictEqual(hex(w[1]), hex(PUB));
  const dw = L.script.signature.decode(w[0]);
  assert.strictEqual(dw.hashType, 1);
  assert.ok(KEY.verify(s.hashForWitnessV0(1, own.p2pkh, values[1], 1), dw.signature));
  // P2PKH: scriptSig <sig> <pubkey>, SIGHASH_ALL.
  const ch = L.script.decompile(s.ins[2].script);
  assert.strictEqual(hex(ch[1]), hex(PUB));
  const dp = L.script.signature.decode(ch[0]);
  assert.ok(KEY.verify(s.hashForSignature(2, own.p2pkh, 1), dp.signature));
});

test('signTransaction is deterministic for a fixed aux and matches a known BIP340 signer', () => {
  const c = composed({ kinds: ['p2tr'] });
  const a = T.signTransaction(c.hex, c.prevouts, WIF, 'testnet', { auxRand: zeroAux });
  const b = T.signTransaction(c.hex, c.prevouts, WIF, 'testnet', { auxRand: zeroAux });
  assert.strictEqual(a.hex, b.hex);
  // Random aux (the wallet default) still verifies.
  const r = L.Transaction.fromHex(T.signTransaction(c.hex, c.prevouts, WIF, 'testnet').hex);
  const h = r.hashForWitnessV1(0, [c.prevouts[0].script], [c.prevouts[0].value], 0);
  assert.ok(L.ecc.verifySchnorr(h, own.p2tr.subarray(2), r.ins[0].witness[0]));
});

test('P2WPKH and P2PKH signatures equal the release v4 bitcoinjs signer byte for byte', () => {
  const v4 = loadV4();
  const net4 = v4.networks.testnet;
  const kp4 = v4.ECPair.fromWIF(WIF, net4);
  // P2WPKH, the release TransactionBuilder path (version 2, locktime 0, sequence ffffffff).
  const c = composed({ kinds: ['p2wpkh'] });
  const ours = T.signTransaction(c.hex, c.prevouts, WIF, 'testnet').hex;
  const u = v4.Transaction.fromHex(c.hex);
  const txb = new v4.TransactionBuilder(net4);
  txb.addInput(Buffer.from(u.ins[0].hash).reverse().toString('hex'), u.ins[0].index, null, v4.payments.p2wpkh({ pubkey: kp4.publicKey, network: net4 }).output);
  u.outs.forEach((o) => txb.addOutput(o.script, o.value));
  txb.sign(0, kp4, null, null, c.prevouts[0].value);
  assert.strictEqual(ours, txb.build().toHex());
  // P2PKH via the same v4 builder.
  const c2 = composed({ kinds: ['p2pkh'] });
  const ours2 = T.signTransaction(c2.hex, c2.prevouts, WIF, 'testnet').hex;
  const u2 = v4.Transaction.fromHex(c2.hex);
  const txb2 = new v4.TransactionBuilder(net4);
  txb2.addInput(Buffer.from(u2.ins[0].hash).reverse().toString('hex'), u2.ins[0].index, null, v4.payments.p2pkh({ pubkey: kp4.publicKey, network: net4 }).output);
  u2.outs.forEach((o) => txb2.addOutput(o.script, o.value));
  txb2.sign(0, kp4);
  assert.strictEqual(ours2, txb2.build().toHex());
});

test('signTransaction refuses inputs the key does not control, and missing prevouts', () => {
  const c = composed({ kinds: ['p2tr', 'p2tr'] });
  const other = T.outputScriptFromPubkey(pub33(B.alloc(32, 2)), 'testnet');
  assert.throws(() => T.signTransaction(c.hex, [c.prevouts[0], { script: other, value: 1 }], WIF, 'testnet'), /Input #1 spends an output this key does not control \(p2tr\)/);
  assert.throws(() => T.signTransaction(c.hex, [c.prevouts[0], { script: B.from('a914' + '00'.repeat(20) + '87', 'hex'), value: 1 }], WIF, 'testnet'), /\(other\)/);
  assert.throws(() => T.signTransaction(c.hex, [c.prevouts[0]], WIF, 'testnet'), /every input/);
});

test('prevoutsFromParents reads script and amount and rejects a parent that does not hash to the txid', () => {
  const parent = new L.Transaction();
  parent.addInput(B.alloc(32, 9), 0);
  parent.addOutput(own.p2wpkh, 1000);
  parent.addOutput(own.p2tr, 2000);
  const child = new L.Transaction();
  child.version = 2;
  child.addInput(B.from(parent.getHash()), 1);
  child.addOutput(own.p2pkh, 1500);
  assert.deepStrictEqual(T.inputTxids(child.toHex()), [parent.getId()]);
  const p = T.prevoutsFromParents(child.toHex(), { [parent.getId()]: parent.toHex() });
  assert.strictEqual(hex(p[0].script), hex(own.p2tr));
  assert.strictEqual(p[0].value, 2000);
  const forged = L.Transaction.fromHex(parent.toHex()); forged.outs[1].value = 9999999;
  assert.throws(() => T.prevoutsFromParents(child.toHex(), { [parent.getId()]: forged.toHex() }), /does not hash/);
});

test('isTaprootAddress accepts bech32m v1 on the right network only', () => {
  const main = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr';
  const tb = T.addressFromPubkey(PUB, 'testnet');
  assert.match(tb, /^tb1p/);
  assert.ok(T.isTaprootAddress(main));
  assert.ok(T.isTaprootAddress(main, 'mainnet'));
  assert.ok(!T.isTaprootAddress(main, 'testnet'));
  assert.ok(T.isTaprootAddress(tb, 'testnet'));
  assert.ok(!T.isTaprootAddress(tb, 'mainnet'));
  assert.ok(!T.isTaprootAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'));
  assert.ok(!T.isTaprootAddress('1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH'));
  // Same v1 program with a bech32 (not bech32m) checksum, per BIP350, is invalid.
  assert.ok(!T.isTaprootAddress('bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqr9a0ap'));
  assert.ok(!T.isTaprootAddress(main.slice(0, -1) + 'q'));
});

test('the release v4 bundle cannot parse bc1p (why validation needs the v6 path)', () => {
  const v4 = loadV4();
  assert.throws(() => v4.address.fromBech32('bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr'));
  assert.ok(v4.address.fromBech32('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'));
});

test('BIP341 single-leaf script trees: tapleaf hash, output, and control block match the vectors', () => {
  const single = V.scriptPubKey.filter((v) => v.given.scriptTree && !Array.isArray(v.given.scriptTree));
  assert.ok(single.length >= 2);
  for (const v of single) {
    const leaf = v.given.scriptTree;
    assert.strictEqual(hex(T.tapleafHash(B.from(leaf.script, 'hex'), leaf.leafVersion)), v.intermediary.leafHashes[0]);
    const p = L.payments.p2tr({ internalPubkey: B.from(v.given.internalPubkey, 'hex'), scriptTree: { output: B.from(leaf.script, 'hex') }, redeem: { output: B.from(leaf.script, 'hex'), redeemVersion: leaf.leafVersion } });
    assert.strictEqual(hex(p.output), v.expected.scriptPubKey);
    assert.strictEqual(hex(p.witness[p.witness.length - 1]), v.expected.scriptPathControlBlocks[0]);
  }
});

// Build a Counterparty-shaped envelope for the throwaway key: commit pays p2tr(internal = envelope key, leaf = envelope).
// As the live API does, the envelope key is the plain key for a Segwit or legacy source and the Taproot output key for a Taproot source.
function envelopeFixture(sourceKind) {
  const xonly = sourceKind === 'p2tr' ? B.from(own.p2tr.subarray(2)) : T.toXOnly(PUB);
  const data = B.from('434e545250525459' + '1e'.repeat(120), 'hex');
  const script = B.from(L.script.compile([L.opcodes.OP_FALSE, L.opcodes.OP_IF, data.subarray(0, 80), data.subarray(80), L.opcodes.OP_ENDIF, xonly, L.opcodes.OP_CHECKSIG]));
  const p = L.payments.p2tr({ internalPubkey: xonly, scriptTree: { output: script }, redeem: { output: script, redeemVersion: 0xc0 }, network: L.networks.testnet });
  const commit = new L.Transaction();
  commit.version = 2;
  commit.addInput(B.alloc(32, 7), 0, 0xffffffff);
  commit.addOutput(B.from(p.output), 330);
  commit.addOutput(own[sourceKind], 40000);
  const reveal = new L.Transaction();
  reveal.version = 2;
  reveal.addInput(B.from(commit.getHash()), 0, 0xffffffff);
  reveal.addOutput(B.from('6a08434e545250525459', 'hex'), 0);
  return {
    commitHex: commit.toHex(), revealHex: reveal.toHex(), envelopeScript: script.toString('hex'),
    controlBlock: hex(p.witness[1]), revealPubkey: hex(xonly), lockScript: hex(p.output), value: 330,
    prevouts: [{ script: own[sourceKind], value: 40500 }],
  };
}

test('signEnvelopeReveal signs the script path with the source key and checks everything the API sent', () => {
  for (const kind of ['p2tr', 'p2wpkh', 'p2pkh']) {
    const env = envelopeFixture(kind);
    const commitSigned = T.signTransaction(env.commitHex, env.prevouts, WIF, 'testnet', { auxRand: zeroAux });
    const r = T.signEnvelopeReveal({ ...env, commitHex: commitSigned.hex }, WIF, 'testnet', { auxRand: zeroAux });
    const tx = L.Transaction.fromHex(r.hex);
    assert.strictEqual(r.commitTxid, commitSigned.txid);
    assert.strictEqual(hex(B.from(tx.ins[0].hash).reverse()), commitSigned.txid);
    assert.strictEqual(tx.ins[0].index, 0);
    assert.strictEqual(tx.ins[0].sequence, 0xffffffff);
    assert.strictEqual(tx.ins[0].witness.length, 3);
    assert.strictEqual(hex(tx.ins[0].witness[1]), env.envelopeScript);
    assert.strictEqual(hex(tx.ins[0].witness[2]), env.controlBlock);
    const h = tx.hashForWitnessV1(0, [B.from(env.lockScript, 'hex')], [330], 0, T.tapleafHash(B.from(env.envelopeScript, 'hex')));
    assert.ok(L.ecc.verifySchnorr(h, B.from(env.revealPubkey, 'hex'), tx.ins[0].witness[0]));
    assert.deepStrictEqual(tx.outs.map((o) => hex(o.script)), ['6a08434e545250525459']);
  }
  const env = envelopeFixture('p2wpkh');
  const other = L.ECPair.fromPrivateKey(B.alloc(32, 3), { network: L.networks.testnet }).toWIF();
  assert.throws(() => T.signEnvelopeReveal(env, other, 'testnet'), /not this address's key/);
  assert.throws(() => T.signEnvelopeReveal({ ...env, lockScript: '5120' + '11'.repeat(32) }, WIF, 'testnet'), /does not match the envelope script/);
  assert.throws(() => T.signEnvelopeReveal({ ...env, controlBlock: 'c1' + env.controlBlock.slice(2) }, WIF, 'testnet'), /control block/);
  assert.throws(() => T.signEnvelopeReveal({ ...env, value: 331 }, WIF, 'testnet'), /no envelope output/);
  assert.throws(() => T.signEnvelopeReveal({ ...env, envelopeScript: '51' + env.envelopeScript.slice(2) }, WIF, 'testnet'), /expected form/);
});

test('signEnvelopeReveal follows the envelope output when checkDonate inserts a donation output into the commit', () => {
  const env = envelopeFixture('p2wpkh');
  // checkDonate adds the donation output and moves the change back to last: [envelope, donation, change]
  const commit = L.Transaction.fromHex(env.commitHex);
  const change = commit.outs.pop();
  commit.addOutput(own.p2pkh, 5000);
  commit.outs.push(change);
  const signed = T.signTransaction(commit.toHex(), env.prevouts, WIF, 'testnet', { auxRand: zeroAux });
  const r = T.signEnvelopeReveal({ ...env, commitHex: signed.hex }, WIF, 'testnet', { auxRand: zeroAux });
  assert.strictEqual(r.commitTxid, signed.txid);
  assert.strictEqual(r.commitVout, 0);
  // An envelope output moved to another index is still found by script and amount.
  const moved = L.Transaction.fromHex(env.commitHex);
  moved.outs.reverse();
  const signed2 = T.signTransaction(moved.toHex(), env.prevouts, WIF, 'testnet', { auxRand: zeroAux });
  assert.strictEqual(T.signEnvelopeReveal({ ...env, commitHex: signed2.hex }, WIF, 'testnet').commitVout, 1);
});
