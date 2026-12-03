// Offline Bitcoin/Dogecoin primitives for fixture building and signature checks.
// Pure Node (crypto only). Never signs: signing is always done by the wallet app.
import crypto from 'node:crypto';

export const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
export const sha256d = (b) => sha256(sha256(b));
export const hash160 = (b) => crypto.createHash('ripemd160').update(sha256(b)).digest();

export function bitcoinMessageDigestOnce(message) {
  const prefix = Buffer.from('Bitcoin Signed Message:\n');
  const body = Buffer.from(message);
  return sha256(Buffer.concat([varint(prefix.length), prefix, varint(body.length), body]));
}

// secp256k1 constants
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const big = (buf) => BigInt('0x' + Buffer.from(buf).toString('hex'));
const buf32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
function modpow(b, e, m) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; }

export function pubFromPriv(priv, compressed = true) {
  const e = crypto.createECDH('secp256k1');
  e.setPrivateKey(Buffer.from(priv));
  return e.getPublicKey(null, compressed ? 'compressed' : 'uncompressed');
}

export function decompress(pub) {
  if (pub.length === 65) return pub;
  const x = big(pub.subarray(1));
  let y = modpow((x * x * x + 7n) % P, (P + 1n) / 4n, P);
  if ((y & 1n) !== BigInt(pub[0] & 1)) y = P - y;
  return Buffer.concat([Buffer.from([4]), buf32(x), buf32(y)]);
}

// Base58Check
const ALPH = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58check(payload) {
  const data = Buffer.concat([payload, sha256d(payload).subarray(0, 4)]);
  let n = big(data); let s = '';
  while (n > 0n) { s = ALPH[Number(n % 58n)] + s; n /= 58n; }
  for (const byte of data) { if (byte === 0) s = '1' + s; else break; }
  return s;
}
export function b58checkDecode(str) {
  let n = 0n; for (const c of str) { const i = ALPH.indexOf(c); if (i < 0) throw new Error('bad b58'); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  let lead = 0; for (const c of str) { if (c === '1') lead++; else break; }
  const data = Buffer.concat([Buffer.alloc(lead), Buffer.from(hex, 'hex')]);
  const payload = data.subarray(0, -4);
  if (!sha256d(payload).subarray(0, 4).equals(data.subarray(-4))) throw new Error('bad checksum');
  return payload;
}

// Bech32 (BIP173, witness v0)
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) { const b = chk >> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= G[i]; }
  return chk;
}
const hrpExpand = (h) => [...[...h].map(c => c.charCodeAt(0) >> 5), 0, ...[...h].map(c => c.charCodeAt(0) & 31)];
function convertBits(data, from, to) {
  let acc = 0, bits = 0; const out = []; const maxv = (1 << to) - 1;
  for (const v of data) { acc = (acc << from) | v; bits += from; while (bits >= to) { bits -= to; out.push((acc >> bits) & maxv); } }
  if (bits > 0) out.push((acc << (to - bits)) & maxv);
  return out;
}
export function bech32Address(hrp, program) {
  const data = [0, ...convertBits(program, 8, 5)];
  const pm = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const chk = []; for (let i = 0; i < 6; i++) chk.push((pm >> (5 * (5 - i))) & 31);
  return hrp + '1' + [...data, ...chk].map(d => CHARSET[d]).join('');
}

// BIP32 private derivation (bitcore HDPrivateKey.fromSeed semantics)
export function masterFromSeed(seed) {
  const I = crypto.createHmac('sha512', 'Bitcoin seed').update(seed).digest();
  return { k: I.subarray(0, 32), c: I.subarray(32) };
}
export function ckdPriv(node, index, hardened) {
  const i = hardened ? index + 0x80000000 : index;
  const ib = Buffer.alloc(4); ib.writeUInt32BE(i >>> 0);
  const data = hardened ? Buffer.concat([Buffer.alloc(1), node.k, ib]) : Buffer.concat([pubFromPriv(node.k, true), ib]);
  const I = crypto.createHmac('sha512', node.c).update(data).digest();
  const k = (big(I.subarray(0, 32)) + big(node.k)) % N;
  return { k: buf32(k), c: I.subarray(32) };
}
export function derivePath(seed, path) {
  let node = masterFromSeed(seed);
  for (const part of path.replace(/^m\//, '').split('/')) {
    const h = part.endsWith("'"); node = ckdPriv(node, parseInt(part), h);
  }
  return node;
}

export function wif(priv, prefix, compressed) {
  return b58check(Buffer.concat([Buffer.from([prefix]), priv, compressed ? Buffer.from([1]) : Buffer.alloc(0)]));
}

// Scripts
export const OP = { OP_0: 0x00, OP_1: 0x51, OP_2: 0x52, OP_3: 0x53, OP_RETURN: 0x6a, OP_DUP: 0x76, OP_HASH160: 0xa9, OP_EQUAL: 0x87, OP_EQUALVERIFY: 0x88, OP_CHECKSIG: 0xac, OP_CHECKSIGVERIFY: 0xad, OP_CHECKMULTISIG: 0xae, OP_DROP: 0x75, OP_DEPTH: 0x74 };
export function push(data) {
  const d = Buffer.from(data);
  if (d.length < 0x4c) return Buffer.concat([Buffer.from([d.length]), d]);
  if (d.length <= 0xff) return Buffer.concat([Buffer.from([0x4c, d.length]), d]);
  const l = Buffer.alloc(2); l.writeUInt16LE(d.length); return Buffer.concat([Buffer.from([0x4d]), l, d]);
}
export const p2pkhScript = (h) => Buffer.concat([Buffer.from([OP.OP_DUP, OP.OP_HASH160]), push(h), Buffer.from([OP.OP_EQUALVERIFY, OP.OP_CHECKSIG])]);
export const p2wpkhScript = (h) => Buffer.concat([Buffer.from([0x00]), push(h)]);
export const p2shScript = (h) => Buffer.concat([Buffer.from([OP.OP_HASH160]), push(h), Buffer.from([OP.OP_EQUAL])]);
export const opReturnScript = (d) => Buffer.concat([Buffer.from([OP.OP_RETURN]), push(d)]);
export function multisigScript(m, pubs) {
  return Buffer.concat([Buffer.from([0x50 + m]), ...pubs.map(push), Buffer.from([0x50 + pubs.length, OP.OP_CHECKMULTISIG])]);
}

export function parseScript(s) {
  const out = []; let i = 0;
  while (i < s.length) {
    const op = s[i++];
    if (op > 0 && op < 0x4c) { out.push(s.subarray(i, i + op)); i += op; }
    else if (op === 0x4c) { const l = s[i]; out.push(s.subarray(i + 1, i + 1 + l)); i += 1 + l; }
    else if (op === 0x4d) { const l = s.readUInt16LE(i); out.push(s.subarray(i + 2, i + 2 + l)); i += 2 + l; }
    else if (op === 0x4e) { const l = s.readUInt32LE(i); out.push(s.subarray(i + 4, i + 4 + l)); i += 4 + l; }
    else out.push(op);
  }
  return out;
}

// Transactions
function varint(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b;
}
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const varbuf = (b) => Buffer.concat([varint(b.length), b]);

// tx: {version, ins:[{hash(internal-order Buffer), index, script, sequence, witness?}], outs:[{value, script}], locktime}
export function serializeTx(tx, withWitness = true) {
  const hasW = withWitness && tx.ins.some(i => i.witness && i.witness.length);
  const parts = [u32(tx.version)];
  if (hasW) parts.push(Buffer.from([0, 1]));
  parts.push(varint(tx.ins.length));
  for (const i of tx.ins) parts.push(i.hash, u32(i.index), varbuf(i.script), u32(i.sequence));
  parts.push(varint(tx.outs.length));
  for (const o of tx.outs) parts.push(u64(o.value), varbuf(o.script));
  if (hasW) for (const i of tx.ins) { const w = i.witness || []; parts.push(varint(w.length)); for (const x of w) parts.push(varbuf(x)); }
  parts.push(u32(tx.locktime));
  return Buffer.concat(parts);
}
export const txid = (tx) => Buffer.from(sha256d(serializeTx(tx, false))).reverse().toString('hex');

export function parseTx(hex) {
  const b = Buffer.from(hex, 'hex'); let o = 0;
  const rd = (n) => { const r = b.subarray(o, o + n); o += n; return r; };
  const rvi = () => { const f = b[o++]; if (f < 0xfd) return f; if (f === 0xfd) { const v = b.readUInt16LE(o); o += 2; return v; } if (f === 0xfe) { const v = b.readUInt32LE(o); o += 4; return v; } const v = Number(b.readBigUInt64LE(o)); o += 8; return v; };
  const tx = { version: b.readUInt32LE(0), ins: [], outs: [] }; o = 4;
  let segwit = false;
  if (b[o] === 0 && b[o + 1] === 1) { segwit = true; o += 2; }
  const nin = rvi();
  for (let i = 0; i < nin; i++) { const hash = rd(32); const index = b.readUInt32LE(o); o += 4; const script = rd(rvi()); const sequence = b.readUInt32LE(o); o += 4; tx.ins.push({ hash, index, script, sequence, witness: [] }); }
  const nout = rvi();
  for (let i = 0; i < nout; i++) { const value = Number(b.readBigUInt64LE(o)); o += 8; tx.outs.push({ value, script: rd(rvi()) }); }
  if (segwit) for (const inp of tx.ins) { const n = rvi(); for (let j = 0; j < n; j++) inp.witness.push(rd(rvi())); }
  tx.locktime = b.readUInt32LE(o); o += 4;
  if (o !== b.length) throw new Error(`trailing bytes in tx (${b.length - o})`);
  tx.segwit = segwit;
  return tx;
}
export const prevTxidOf = (inp) => Buffer.from(inp.hash).reverse().toString('hex');

// Sighash preimage hashed once; ECDSA verify with 'sha256' applies the second hash.
export function legacySighashOnce(tx, idx, scriptCode, hashType) {
  const copy = { ...tx, ins: tx.ins.map((i, j) => ({ ...i, witness: [], script: j === idx ? scriptCode : Buffer.alloc(0) })) };
  return sha256(Buffer.concat([serializeTx(copy, false), u32(hashType)]));
}
export function bip143SighashOnce(tx, idx, scriptCode, value, hashType) {
  const hashPrevouts = sha256d(Buffer.concat(tx.ins.map(i => Buffer.concat([i.hash, u32(i.index)]))));
  const hashSequence = sha256d(Buffer.concat(tx.ins.map(i => u32(i.sequence))));
  const hashOutputs = sha256d(Buffer.concat(tx.outs.map(o => Buffer.concat([u64(o.value), varbuf(o.script)]))));
  const i = tx.ins[idx];
  return sha256(Buffer.concat([u32(tx.version), hashPrevouts, hashSequence, i.hash, u32(i.index), varbuf(scriptCode), u64(value), u32(i.sequence), hashOutputs, u32(tx.locktime), u32(hashType)]));
}

export function verifyEcdsa(pub, digestOnce, sigWithType) {
  const der = sigWithType.subarray(0, -1);
  const full = decompress(pub);
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'secp256k1', x: full.subarray(1, 33).toString('base64url'), y: full.subarray(33).toString('base64url') }, format: 'jwk' });
  return crypto.verify('sha256', digestOnce, { key, dsaEncoding: 'der' }, der);
}
export function isLowS(sigWithType) {
  const der = sigWithType.subarray(0, -1);
  const rlen = der[3]; const slen = der[5 + rlen]; const s = big(der.subarray(6 + rlen, 6 + rlen + slen));
  return s <= N / 2n;
}

