// Build frozen offline fixtures for both wallets. Run once; harness.mjs only reads the output.
// Usage: node make-fixtures.mjs   (reuses fixtures/test-keys.json when present; never prints key material)
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import * as B from './lib/btc.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const argv = process.argv.slice(2);
const option = (name) => { const index = argv.indexOf(name); return index === -1 ? null : argv[index + 1]; };
const FIX = option('--output-dir') ? path.resolve(option('--output-dir')) : path.join(HERE, 'fixtures');
fs.mkdirSync(FIX, { recursive: true });
const KEYFILE = path.join(FIX, 'test-keys.json');
const app = option('--app');
const MNEMONIC_JS = app ? path.join(path.resolve(app), 'Contents/Resources/app.nw/js/mnemonic.js') : path.join(HERE, 'apps/before/FreeWallet.app/Contents/Resources/app.nw/js/mnemonic.js');

function loadMnemonic() {
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(MNEMONIC_JS, 'utf8'), { module: mod, exports: mod.exports, require: createRequire(import.meta.url) });
  return mod.exports;
}

// Throwaway test material: no funds, never used on any network.
let keys;
if (fs.existsSync(KEYFILE)) {
  keys = JSON.parse(fs.readFileSync(KEYFILE, 'utf8'));
} else {
  const Mnemonic = loadMnemonic();
  const m = new Mnemonic(128);
  const words = m.toWords().join(' ');
  keys = {
    note: 'Throwaway harness test material. No funds. Never use on any network.',
    mnemonic: words,
    importPrivHex: { c: crypto.randomBytes(32).toString('hex'), u: crypto.randomBytes(32).toString('hex'), w: crypto.randomBytes(32).toString('hex') },
  };
  fs.writeFileSync(KEYFILE, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 });
}
const Mnemonic = loadMnemonic();
const seedHex = Mnemonic.fromWords(keys.mnemonic.trim().split(' ')).toHex();
const seed = Buffer.from(seedHex, 'hex');

const NETS = {
  freewallet: {
    mainnet: { p2pkh: 0x00, p2sh: 0x05, wif: 0x80, hrp: 'bc' },
    testnet: { p2pkh: 0x6f, p2sh: 0xc4, wif: 0xef, hrp: 'tb' },
    unit: 1, prevValue: 100000, dust: 546, msDust: 7800,
  },
  dogewallet: {
    mainnet: { p2pkh: 0x1e, p2sh: 0x16, wif: 0x9e },
    testnet: { p2pkh: 0x71, p2sh: 0xc4, wif: 0xf1 },
    unit: 1, prevValue: 10000000000, dust: 100000000, msDust: 100000000,
  },
};

const hd = (i) => { const n = B.derivePath(seed, `m/0'/0/${i}`); return { priv: n.k, pub: B.pubFromPriv(n.k, true) }; };
const fromHex = (h, compressed) => { const priv = Buffer.from(h, 'hex'); return { priv, pub: B.pubFromPriv(priv, compressed), compressed }; };
const dataKey = (n) => B.pubFromPriv(B.sha256(Buffer.from('harness-data-key-' + n)), true);

function addrP2pkh(net, pub) { return B.b58check(Buffer.concat([Buffer.from([net.p2pkh]), B.hash160(pub)])); }
function addrP2wpkh(net, pub) { return B.bech32Address(net.hrp, B.hash160(pub)); }

function buildWallet(wallet) {
  const W = NETS[wallet];
  const M = W.mainnet, T = W.testnet;
  const prevTxs = {};
  const utxos = {};
  let fakeN = 0;
  // Fake previous tx paying `value` to `script`; its own input is a fake outpoint.
  function prev(script, value, addrForUtxo) {
    const tx = { version: 1, ins: [{ hash: B.sha256(Buffer.from(`harness-fake-prev-${wallet}-${fakeN++}`)), index: 0, script: Buffer.alloc(0), sequence: 0xffffffff }], outs: [{ value, script }], locktime: 0 };
    const id = B.txid(tx);
    prevTxs[id] = B.serializeTx(tx).toString('hex');
    if (addrForUtxo) (utxos[addrForUtxo] ||= []).push({ txid: id, vout: 0, value });
    return { txid: id, vout: 0, value, script };
  }
  // Unsigned spend. scriptSigMode: 'empty' (Counterparty v10 shape) or 'prevout' (legacy API shape) or a Buffer.
  function unsigned(inputs, outs, scriptSigMode, version) {
    const tx = { version, ins: inputs.map(p => ({ hash: Buffer.from(p.txid, 'hex').reverse(), index: p.vout, script: Buffer.isBuffer(p.scriptSig) ? p.scriptSig : (scriptSigMode === 'prevout' ? p.script : Buffer.alloc(0)), sequence: 0xffffffff })), outs, locktime: 0 };
    return B.serializeTx(tx).toString('hex');
  }
  const out = (value, script) => ({ value, script });
  const opret = B.opReturnScript(Buffer.concat([Buffer.from('HARNESS0'), B.sha256(Buffer.from('cp-data-' + wallet)).subarray(0, 20)]));
  const cases = [];
  const ssMode = wallet === 'freewallet' ? 'empty' : 'prevout';
  const ver = wallet === 'freewallet' ? 2 : 1;

  const k0 = hd(0), k3 = hd(3), k7 = hd(7);
  const kc = fromHex(keys.importPrivHex.c, true), ku = fromHex(keys.importPrivHex.u, false), kw = fromHex(keys.importPrivHex.w, true);
  const d1 = dataKey(1), d2 = dataKey(2);
  const destP2pkh = addrP2pkh(M, d1);
  const destScript = B.p2pkhScript(B.hash160(d1));
  const V = W.prevValue, fee = wallet === 'freewallet' ? 2000 : 1000000;

  function legacyCase(id, k, net, opts = {}) {
    const srcScript = B.p2pkhScript(B.hash160(k.pub));
    const src = addrP2pkh(net, k.pub);
    const nIn = opts.inputs || 1;
    const ins = [];
    for (let i = 0; i < nIn; i++) ins.push({ ...prev(opts.prevScript || srcScript, V, src), type: opts.prevScript ? 'bare-multisig' : 'p2pkh', pubkey: k.pub.toString('hex') });
    const total = V * nIn;
    const destS = net === M ? destScript : B.p2pkhScript(B.hash160(d1));
    const dest = net === M ? destP2pkh : addrP2pkh(net, d1);
    let outs;
    if (opts.shape === 'opreturn') outs = [out(W.dust, destS), out(0, opret), out(total - W.dust - fee, srcScript)];
    else if (opts.shape === 'multisig') outs = [out(W.dust, destS), out(W.msDust, B.multisigScript(1, [d1, d2, k.pub])), out(total - W.dust - W.msDust - fee, srcScript)];
    else if (opts.shape === 'donation') outs = [out(W.dust, destS), out(total - W.dust - fee, srcScript)];
    else outs = [out(Math.floor(total / 2), destS), out(total - Math.floor(total / 2) - fee, srcScript)];
    cases.push({ id, fn: 'signTransaction', network: net === M ? 'mainnet' : 'testnet', source: src, destination: [dest], unsignedHex: unsigned(ins, outs, ssMode, ver), inputs: ins.map(serIn), donation: !!opts.donation, signer: opts.signer || 'hd' });
  }
  function serIn(p) { return { txid: p.txid, vout: p.vout, value: p.value, scriptPubKey: p.script.toString('hex'), type: p.type, pubkey: p.pubkey, scriptCode: p.scriptCode ? p.scriptCode.toString('hex') : undefined }; }

  legacyCase(`${wallet}-p2pkh-hd0-send`, k0, M);
  legacyCase(`${wallet}-p2pkh-hd0-party-opreturn`, k0, M, { shape: 'opreturn' });
  legacyCase(`${wallet}-p2pkh-hd0-party-multisig-data`, k0, M, { shape: 'multisig' });
  legacyCase(`${wallet}-p2pkh-hd0-two-inputs`, k0, M, { inputs: 2 });
  legacyCase(`${wallet}-p2pkh-hd7-send`, k7, M);
  legacyCase(`${wallet}-p2pkh-wif-compressed-send`, kc, M, { signer: 'import-c' });
  legacyCase(`${wallet}-p2pkh-wif-uncompressed-send`, ku, M, { signer: 'import-u' });
  // Counterparty-style unsorted key order (bitcore MultiSig input sorts keys, so the shipped code rejects this; kept to pin that behavior)
  legacyCase(`${wallet}-bare-multisig-unsorted-input-send`, k0, M, { prevScript: B.multisigScript(1, [k0.pub, d2].sort(Buffer.compare).reverse()) });
  legacyCase(`${wallet}-bare-multisig-sorted-input-send`, k0, M, { prevScript: B.multisigScript(1, [k0.pub, d2].sort(Buffer.compare)) });
  legacyCase(`${wallet}-testnet-p2pkh-hd0-send`, k0, T);
  legacyCase(`${wallet}-p2pkh-hd0-donation`, k0, M, { shape: 'donation', donation: true });

  // Counterparty/Dogeparty P2SH data-encoding second tx: scriptSig = <redeemScript>, signed via signP2SHTransaction.
  {
    const redeem = Buffer.concat([B.push(B.sha256(Buffer.from('p2sh-chunk-' + wallet)).subarray(0, 30)), Buffer.from([B.OP.OP_DROP]), B.push(k0.pub), Buffer.from([B.OP.OP_CHECKSIGVERIFY, B.OP.OP_1, B.OP.OP_DROP, B.OP.OP_DEPTH, B.OP.OP_0, B.OP.OP_EQUAL])]);
    const p = prev(B.p2shScript(B.hash160(redeem)), V, null);
    const inp = { ...p, scriptSig: B.push(redeem), type: 'p2sh-party', pubkey: k0.pub.toString('hex'), scriptCode: redeem };
    const srcScript = B.p2pkhScript(B.hash160(k0.pub));
    const outs = [out(0, opret), out(V - fee, srcScript)];
    cases.push({ id: `${wallet}-p2sh-party-second-tx`, fn: wallet === 'freewallet' ? 'signP2SHTransaction' : 'signTransaction', network: 'mainnet', source: addrP2pkh(M, k0.pub), destination: [destP2pkh], unsignedHex: unsigned([inp], outs, null, ver), inputs: [serIn(inp)], donation: false, signer: 'hd' });
  }

  if (wallet === 'freewallet') {
    // bitcoinjs TransactionBuilder path (any bech32 source or destination)
    function segwitCase(id, k, net, opts = {}) {
      const isW = opts.sourceType !== 'p2pkh';
      const srcScript = isW ? B.p2wpkhScript(B.hash160(k.pub)) : B.p2pkhScript(B.hash160(k.pub));
      const src = isW ? addrP2wpkh(net, k.pub) : addrP2pkh(net, k.pub);
      const nIn = opts.inputs || 1;
      const ins = [];
      for (let i = 0; i < nIn; i++) ins.push({ ...prev(srcScript, V, src), type: isW ? 'p2wpkh' : 'p2pkh', pubkey: k.pub.toString('hex') });
      const total = V * nIn;
      const destS = B.p2wpkhScript(B.hash160(d1));
      const dest = addrP2wpkh(net, d1);
      let outs;
      if (opts.shape === 'opreturn') outs = [out(W.dust, destS), out(0, opret), out(total - W.dust - fee, srcScript)];
      else outs = [out(Math.floor(total / 2), destS), out(total - Math.floor(total / 2) - fee, srcScript)];
      cases.push({ id, fn: 'signTransaction', network: net === M ? 'mainnet' : 'testnet', source: src, destination: [dest], unsignedHex: unsigned(ins, outs, 'empty', 2), inputs: ins.map(serIn), donation: false, signer: opts.signer || 'hd' });
    }
    segwitCase('freewallet-p2wpkh-hd0-send', k0, M);
    segwitCase('freewallet-p2wpkh-hd0-party-opreturn', k0, M, { shape: 'opreturn' });
    segwitCase('freewallet-p2wpkh-hd0-two-inputs', k0, M, { inputs: 2 });
    segwitCase('freewallet-p2wpkh-hd3-send', k3, M);
    segwitCase('freewallet-p2wpkh-wif-imported-send', kw, M, { signer: 'import-w' });
    segwitCase('freewallet-testnet-p2wpkh-hd0-send', k0, T);
    segwitCase('freewallet-p2pkh-hd0-to-bech32-dest', k0, M, { sourceType: 'p2pkh' });
  }

  cases.push({ id: `${wallet}-message-p2pkh-hd0`, fn: 'signMessage', network: 'mainnet', source: addrP2pkh(M, k0.pub), message: 'EOL harness message 1', pubkey: k0.pub.toString('hex') });
  if (wallet === 'freewallet') cases.push({ id: 'freewallet-message-p2wpkh-hd0', fn: 'signMessage', network: 'mainnet', source: addrP2wpkh(M, k0.pub), message: 'EOL harness message 2', pubkey: k0.pub.toString('hex') });

  const expected = {
    hdP2pkhMainnet: [...Array(10).keys()].map(i => addrP2pkh(M, hd(i).pub)),
    hdP2pkhTestnet: [...Array(10).keys()].map(i => addrP2pkh(T, hd(i).pub)),
    imported: { c: addrP2pkh(M, kc.pub), u: addrP2pkh(M, ku.pub) },
  };
  if (wallet === 'freewallet') {
    expected.hdBech32Mainnet = [...Array(10).keys()].map(i => addrP2wpkh(M, hd(i).pub));
    expected.hdBech32Testnet = [...Array(10).keys()].map(i => addrP2wpkh(T, hd(i).pub));
    expected.imported.w = addrP2wpkh(M, kw.pub);
  }
  return {
    wallet,
    note: 'Frozen offline fixtures. Fake prevouts; nothing here exists on any network. Key material lives only in test-keys.json.',
    generatedAt: new Date().toISOString(),
    expected, prevTxs, utxos, cases,
    unsupported: wallet === 'freewallet'
      ? [{ type: 'p2tr (taproot)', evidence: "addNewWalletAddress(type='taproot') only sets a label ('Coming soon'); no taproot derivation or signing exists in the shipped js." }]
      : [{ type: 'p2wpkh / p2tr', evidence: "createWallet comments out bech32 generation and addNewWalletAddress(type='taproot') is 'Coming soon'; Dogecoin has no segwit." }],
  };
}

// WIF strings are derived inside the harness job only; store the per-wallet WIFs in the key file (0600).
keys.wif = {
  freewallet: { c: B.wif(Buffer.from(keys.importPrivHex.c, 'hex'), 0x80, true), u: B.wif(Buffer.from(keys.importPrivHex.u, 'hex'), 0x80, false), w: B.wif(Buffer.from(keys.importPrivHex.w, 'hex'), 0x80, true) },
  dogewallet: { c: B.wif(Buffer.from(keys.importPrivHex.c, 'hex'), 0x9e, true), u: B.wif(Buffer.from(keys.importPrivHex.u, 'hex'), 0x9e, false) },
};
fs.writeFileSync(KEYFILE, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 });
fs.chmodSync(KEYFILE, 0o600);

const wallets = option('--wallet') ? [option('--wallet')] : ['freewallet', 'dogewallet'];
for (const w of wallets) {
  const f = path.join(FIX, `${w}.json`);
  if (fs.existsSync(f) && !process.argv.includes('--force')) { console.log(`kept existing ${path.relative(HERE, f)} (pass --force to rebuild)`); continue; }
  const data = buildWallet(w);
  fs.writeFileSync(f, JSON.stringify(data, null, 2) + '\n');
  console.log(`wrote ${path.relative(HERE, f)}: ${data.cases.length} cases, ${Object.keys(data.prevTxs).length} fake prev txs`);
}
console.log(`key material: ${path.relative(HERE, KEYFILE)} (mode 0600, not printed)`);
console.log('next: node harness.mjs --app <path to .app> --label before --wallet freewallet');
