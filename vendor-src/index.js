// Entry for js/bitcoinjs6.min.js: bitcoinjs-lib v6 with its ECC backend, exposed as the global `bitcoinjs6`.
// Only FreeWallet's Taproot code uses this global; the v4 `bitcoinjs` and bitcore bundles are untouched.
var bitcoin = require('bitcoinjs-lib');
var ecc = require('@bitcoinerlab/secp256k1');
var ECPairFactory = require('ecpair').ECPairFactory;
var Buffer = require('buffer').Buffer;

bitcoin.initEccLib(ecc);

var lib = {
  VERSIONS: {
    'bitcoinjs-lib': require('bitcoinjs-lib/package.json').version,
    '@bitcoinerlab/secp256k1': require('@bitcoinerlab/secp256k1/package.json').version,
    ecpair: require('ecpair/package.json').version
  },
  Buffer: Buffer,
  ecc: ecc,
  ECPair: ECPairFactory(ecc),
  Transaction: bitcoin.Transaction,
  Psbt: bitcoin.Psbt,
  address: bitcoin.address,
  crypto: bitcoin.crypto,
  networks: bitcoin.networks,
  opcodes: bitcoin.opcodes,
  payments: bitcoin.payments,
  script: bitcoin.script
};

// Assign directly (no UMD): the NW.js page has a global `require` from other bundles.
(typeof window !== 'undefined' ? window : globalThis).bitcoinjs6 = lib;
