// EOL byte-for-byte signing harness for FreeWallet / DogeWallet.
// Usage: node harness.mjs --app <path to .app> --label before|after|<x> --wallet freewallet|dogewallet
//                         [--profile <old-profile dir>] [--make-profile]
// Writes results/<wallet>-<label>.json (+ a run-stamped copy under results/runs/).
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import * as B from './lib/btc.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const HARNESS_VERSION = '1.0.0';
const PASSWORD = 'harness-pass-1';

function args() {
  const a = process.argv.slice(2); const o = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--make-profile') o.makeProfile = true;
    else if (a[i] === '--chromium-arg') (o.chromiumArgs ||= []).push(a[++i]);
    else if (a[i].startsWith('--')) o[a[i].slice(2)] = a[++i];
  }
  if (!o.app || !o.label || !['freewallet', 'dogewallet'].includes(o.wallet)) {
    console.error('usage: node harness.mjs --app <path to .app> --label <label> --wallet freewallet|dogewallet [--profile <dir>] [--make-profile] [--chromium-arg <arg>]...');
    process.exit(2);
  }
  o.app = path.resolve(o.app.replace(/\/$/, ''));
  if (o.profile) o.profile = path.resolve(o.profile.replace(/\/$/, ''));
  return o;
}
const opt = args();
const resultDir = opt['result-dir'] ? path.resolve(opt['result-dir']) : path.join(HERE, 'results');
const workDir = opt['work-dir'] ? path.resolve(opt['work-dir']) : HERE;
const fixtureDir = opt['fixture-dir'] ? path.resolve(opt['fixture-dir']) : path.join(HERE, 'fixtures');
const fixtures = JSON.parse(fs.readFileSync(path.join(fixtureDir, `${opt.wallet}.json`), 'utf8'));
const keyFile = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'test-keys.json'), 'utf8'));
const keys = { mnemonic: keyFile.mnemonic, wif: keyFile.wif[opt.wallet] };
const redact = [keyFile.mnemonic, ...Object.values(keyFile.wif[opt.wallet]), ...Object.values(keyFile.importPrivHex)];
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const runDir = path.join(workDir, 'runs', `${opt.wallet}-${opt.label}-${stamp}`);
fs.mkdirSync(runDir, { recursive: true });
const log = (...m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${opt.wallet}/${opt.label}:`, ...m);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const scrub = (s) => { s = String(s); for (const r of redact) if (r) s = s.split(r).join('[REDACTED]'); return s; };

// 1. Prepare a harness-owned copy of the app with the inject hooks (the original bundle is never touched).
function prepareApp() {
  const name = path.basename(opt.app);
  const copyRoot = path.join(workDir, 'work-apps', `${opt.label}-${sha(opt.app).slice(0, 10)}`);
  const copy = path.join(copyRoot, name);
  if (!fs.existsSync(copy)) {
    fs.mkdirSync(copyRoot, { recursive: true });
    execFileSync('ditto', ['--noqtn', opt.app, copy]);
  }
  const appnw = path.join(copy, 'Contents/Resources/app.nw');
  const pkgPath = path.join(appnw, 'package.json');
  const origPkg = JSON.parse(fs.readFileSync(path.join(opt.app, 'Contents/Resources/app.nw/package.json'), 'utf8'));
  if (origPkg.inject_js_start || origPkg.inject_js_end) throw new Error('shipped package.json already uses inject_js_*; harness hook would collide');
  const pkg = { ...origPkg, inject_js_start: 'harness-inject-start.js', inject_js_end: 'harness-inject-end.js' };
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  for (const f of ['harness-inject-start.js', 'harness-inject-end.js']) fs.copyFileSync(path.join(HERE, 'runner', f), path.join(appnw, f));
  // Make the copy owner-writable first; some shipped NW.js resources are mode 0400 and xattr -d fails on them.
  execFileSync('chmod', ['-R', 'u+w', copy]);
  execFileSync('xattr', ['-dr', 'com.apple.quarantine', copy]);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', copy]);
  let exe = 'nwjs';
  try { exe = execFileSync('plutil', ['-extract', 'CFBundleExecutable', 'raw', path.join(copy, 'Contents/Info.plist')]).toString().trim(); } catch {}
  const bin = path.join(copy, 'Contents/MacOS', exe);
  const fileOut = execFileSync('file', [bin]).toString();
  const fwDir = path.join(copy, 'Contents/Frameworks/nwjs Framework.framework/Versions');
  const fwVersions = fs.existsSync(fwDir) ? fs.readdirSync(fwDir).filter(x => x !== 'Current') : [];
  const plist = (k) => { try { return execFileSync('plutil', ['-extract', k, 'raw', path.join(opt.app, 'Contents/Info.plist')]).toString().trim(); } catch { return null; } };
  return {
    copy, bin,
    info: {
      originalApp: opt.app, copy, binaryArch: /arm64/.test(fileOut) ? 'arm64' : (/x86_64/.test(fileOut) ? 'x86_64' : fileOut.trim()),
      bundleVersion: plist('CFBundleVersion'), chromiumFramework: fwVersions,
      appPackageVersion: origPkg.version,
      patch: 'copied app.nw/package.json gains inject_js_start=harness-inject-start.js and inject_js_end=harness-inject-end.js; those two files are added; nothing else changes',
    },
  };
}

// 2. Local fixture server, reached through the wallet's own WALLET_SERVER_INFO setting. All other hosts are blocked.
function startServer() {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const cors = { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...cors }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
      let m, hit = 'miss';
      if (req.method === 'OPTIONS') { hit = 'preflight'; res.writeHead(204, cors); res.end(); }
      else if ((m = u.pathname.match(/^\/v2\/bitcoin\/transactions\/([0-9a-f]{64})$/))) {
        const hex = fixtures.prevTxs[m[1]];
        if (hex) { hit = 'getTx'; send(200, { result: { tx_hash: m[1], hex } }); } else send(404, { error: 'unknown tx' });
      } else if ((m = u.pathname.match(/^\/v2\/bitcoin\/addresses\/([^/]+)\/utxos$/))) {
        hit = 'getUTXOs'; send(200, { result: fixtures.utxos[m[1]] || [] });
      } else if (req.method === 'POST' && /get_unspent_txouts/.test(body)) {
        let a = null; try { a = JSON.parse(body).params.address; } catch {}
        hit = 'get_unspent_txouts'; send(200, { result: fixtures.utxos[a] || [] });
      } else send(404, { error: 'not stubbed' });
      requests.push({ method: req.method, path: u.pathname, hit });
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port, requests })));
}

// 3. Launch the app once in a given mode; the inject hook writes results and quits the app.
async function launch(app, mode, udDir, serverPort) {
  const out = path.join(runDir, `out-${mode}.json`);
  const jobFile = path.join(runDir, `job-${mode}.json`);
  const job = { mode, out, serverPort, password: PASSWORD, keys, cases: fixtures.cases, redact, settleMs: 4000, caseTimeoutMs: 20000 };
  fs.writeFileSync(jobFile, JSON.stringify(job), { mode: 0o600 });
  const logFile = path.join(runDir, `${mode}.stderr.log`);
  const fd = fs.openSync(logFile, 'w');
  const argv = [`--user-data-dir=${udDir}`, '--enable-logging=stderr', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', '--proxy-server=http://127.0.0.1:9', ...(opt.chromiumArgs || [])];
  const child = spawn(app.bin, argv, { env: { ...process.env, HARNESS_JOB: jobFile }, stdio: ['ignore', fd, fd], detached: false });
  const pid = child.pid;
  log(`launched ${mode} pid ${pid}`);
  let exited = false, exitCode = null;
  child.on('exit', (c, s) => { exited = true; exitCode = c ?? s; });
  const deadline = Date.now() + 300000;
  while (!fs.existsSync(out) && !exited && Date.now() < deadline) await new Promise(r => setTimeout(r, 1000));
  const gotOut = fs.existsSync(out);
  const quitDeadline = Date.now() + 30000;
  while (!exited && Date.now() < quitDeadline) await new Promise(r => setTimeout(r, 500));
  let killed = false;
  if (!exited) { try { process.kill(pid, 'SIGTERM'); killed = true; } catch {} await new Promise(r => setTimeout(r, 5000)); }
  // A browser wedged in a Rosetta assertion ignores SIGTERM; escalate on the same recorded pid only.
  if (!exited) { try { process.kill(pid, 'SIGKILL'); killed = 'SIGKILL'; } catch {} await new Promise(r => setTimeout(r, 2000)); }
  fs.closeSync(fd);
  const stderr = fs.readFileSync(logFile, 'utf8');
  fs.writeFileSync(logFile, scrub(stderr));
  const rosetta = /arm_interval\(\)\.contains\(address\)/.test(stderr);
  const res = gotOut ? JSON.parse(fs.readFileSync(out, 'utf8')) : { fatal: (killed ? 'no results within 300 s; harness sent SIGTERM to its recorded pid' : `app exited (code ${exitCode}) before writing results`) + (rosetta ? '; stderr shows Rosetta assertion arm_interval().contains(address) (CodeFragmentMetadata.cpp)' : '') };
  res.process = { pid, exitCode, killedByHarness: killed, wroteResults: gotOut };
  res.stderrSummary = summarizeStderr(scrub(stderr));
  fs.writeFileSync(out, JSON.stringify(res, null, 1));
  log(`${mode} done: ${gotOut ? 'results written' : res.fatal}; exit ${exitCode}${killed ? ' (killed after quit timeout)' : ''}`);
  return res;
}

function summarizeStderr(s) {
  const lines = s.split('\n');
  const consoleLines = lines.filter(l => /:CONSOLE[:(]/.test(l)).length;
  const errs = [...new Set(lines.filter(l => /:(ERROR|FATAL)[:]/.test(l)).map(l => l.replace(/^\[[^\]]*\]\s*/, '').slice(0, 300)))];
  return { lines: lines.length, consoleLines, distinctErrors: errs.slice(0, 40), distinctErrorCount: errs.length };
}

// 4. Offline verification of each signed tx against the fixture.
function compactToDer(sig64) {
  const int = (b) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; b = b.subarray(i); if (b[0] & 0x80) b = Buffer.concat([Buffer.alloc(1), b]); return Buffer.concat([Buffer.from([2, b.length]), b]); };
  const r = int(sig64.subarray(0, 32)), s = int(sig64.subarray(32, 64));
  return Buffer.concat([Buffer.from([0x30, r.length + s.length]), r, s, Buffer.from([1])]);
}
function verifyMessage(c, sigB64) {
  const sig = Buffer.from(sigB64, 'base64');
  const prefix = Buffer.from('Bitcoin Signed Message:\n'); const msg = Buffer.from(c.message);
  const pre = Buffer.concat([Buffer.from([prefix.length]), prefix, Buffer.from([msg.length]), msg]);
  const ok = sig.length === 65 && B.verifyEcdsa(Buffer.from(c.pubkey, 'hex'), B.sha256(pre), compactToDer(sig.subarray(1)));
  return { ok, header: sig[0] };
}
function verifyTx(c, hex) {
  const v = { ok: false, inputs: [], notes: [] };
  let tx; try { tx = B.parseTx(hex); } catch (e) { v.notes.push('parse failed: ' + e.message); return v; }
  const ref = B.parseTx(c.unsignedHex);
  v.version = tx.version; v.locktime = tx.locktime; v.segwit = tx.segwit;
  v.outpointsMatch = tx.ins.length === c.inputs.length && tx.ins.every((i, k) => B.prevTxidOf(i) === c.inputs[k].txid && i.index === c.inputs[k].vout);
  const outKey = (o) => o.value + ':' + o.script.toString('hex');
  v.outputsMatch = tx.outs.length === ref.outs.length && tx.outs.every((o, k) => outKey(o) === outKey(ref.outs[k]));
  if (c.donation) {
    v.outputCount = { fixture: ref.outs.length, signed: tx.outs.length };
    v.donationOutputAdded = tx.outs.length === ref.outs.length + 1;
  }
  tx.ins.forEach((inp, k) => {
    const f = c.inputs[k] || {}; const r = { type: f.type, ok: false };
    try {
      const pub = Buffer.from(f.pubkey, 'hex'); let sig, digest;
      const ss = B.parseScript(inp.script);
      if (f.type === 'p2wpkh') {
        sig = inp.witness[0]; r.pubkeyMatches = inp.witness[1] && inp.witness[1].equals(pub);
        digest = B.bip143SighashOnce(tx, k, B.p2pkhScript(B.hash160(pub)), f.value, sig[sig.length - 1]);
      } else if (f.type === 'p2pkh') {
        sig = ss[0]; r.pubkeyMatches = Buffer.isBuffer(ss[1]) && ss[1].equals(pub);
        digest = B.legacySighashOnce(tx, k, Buffer.from(f.scriptPubKey, 'hex'), sig[sig.length - 1]);
      } else if (f.type === 'p2sh-party') {
        sig = ss[0]; r.redeemScriptKept = Buffer.isBuffer(ss[1]) && ss[1].toString('hex') === f.scriptCode; r.pubkeyMatches = true;
        digest = B.legacySighashOnce(tx, k, Buffer.from(f.scriptCode, 'hex'), sig[sig.length - 1]);
      } else if (f.type === 'bare-multisig') {
        sig = ss[1]; r.leadingOp0 = ss[0] === 0; r.pubkeyMatches = true;
        digest = B.legacySighashOnce(tx, k, Buffer.from(f.scriptPubKey, 'hex'), sig[sig.length - 1]);
      }
      r.sighashType = sig[sig.length - 1];
      r.lowS = B.isLowS(sig);
      r.sigLen = sig.length;
      r.sigValid = B.verifyEcdsa(pub, digest, sig);
      r.ok = r.sigValid && r.pubkeyMatches !== false && r.sighashType === 1;
    } catch (e) { r.error = e.message; }
    v.inputs.push(r);
  });
  v.ok = v.outpointsMatch && (c.donation ? v.donationOutputAdded : v.outputsMatch) && v.inputs.every(i => i.ok);
  return v;
}
// Transaction with every signature removed, for comparing randomized signing paths.
function skeleton(hex) {
  const tx = B.parseTx(hex);
  const strip = (chunks) => chunks.filter(ch => !(Buffer.isBuffer(ch) && ch.length >= 64 && ch.length <= 73 && ch[0] === 0x30));
  return sha(JSON.stringify({ v: tx.version, l: tx.locktime, ins: tx.ins.map(i => [B.prevTxidOf(i), i.index, i.sequence, strip(B.parseScript(i.script)).map(x => Buffer.isBuffer(x) ? x.toString('hex') : x), strip(i.witness).map(x => x.toString('hex'))]), outs: tx.outs.map(o => [o.value, o.script.toString('hex')]) }));
}

function analyzeCases(res) {
  const cases = {};
  for (const c of fixtures.cases) {
    const p1 = res.passes?.[0]?.[c.id], p2 = res.passes?.[1]?.[c.id];
    const e = { fn: c.fn, network: c.network, source: c.source };
    if (!p1 || !p2) { e.status = 'missing'; cases[c.id] = e; continue; }
    const v1 = p1.hex || p1.signature, v2 = p2.hex || p2.signature;
    e.status = (p1.status === 'ok' && p2.status === 'ok') ? 'ok' : `${p1.status}/${p2.status}`;
    if (p1.error || p2.error) e.error = scrub(p1.error || p2.error);
    const consoleErr = [...(p1.console || []), ...(p2.console || [])].filter(m => m.level !== 'log' || /error/i.test(m.text)).map(m => scrub(m.text).slice(0, 300));
    if (consoleErr.length) e.console = [...new Set(consoleErr)].slice(0, 6);
    if (e.status !== 'ok') { cases[c.id] = e; continue; }
    e.deterministic = v1 === v2;
    if (c.fn === 'signMessage') {
      e.signature = v1; e.sha256 = sha(v1);
      e.verify = verifyMessage(c, v1); e.verify2 = verifyMessage(c, v2).ok;
    } else {
      e.hex = v1; e.sha256 = sha(v1);
      e.verify = verifyTx(c, v1);
      if (!e.deterministic) { e.hex2 = v2; e.verify2 = verifyTx(c, v2).ok; }
      e.skeleton = skeleton(v1);
    }
    e.compareBy = e.deterministic ? 'exact-bytes' : 'skeleton-plus-signature-validity';
    cases[c.id] = e;
  }
  return cases;
}

function checkAddresses(res) {
  const exp = fixtures.expected; const a = res.addresses || {};
  const book = new Set((a.book || []).map(x => x.split('|')[3]));
  const r = {
    hdP2pkhMainnetMatchesNode: JSON.stringify(a.hdP2pkhMainnet) === JSON.stringify(exp.hdP2pkhMainnet),
    bookHasHdP2pkhMainnet: exp.hdP2pkhMainnet.every(x => book.has(x)),
    bookHasHdP2pkhTestnet: exp.hdP2pkhTestnet.every(x => book.has(x)),
    importedInBook: Object.values(exp.imported).every(x => book.has(x)),
    importedKeyAddressesMatch: JSON.stringify([...(a.importedKeyAddresses || [])].sort()) === JSON.stringify(Object.values(exp.imported).sort()),
  };
  if (exp.hdBech32Mainnet) { r.bookHasHdBech32Mainnet = exp.hdBech32Mainnet.every(x => book.has(x)); r.bookHasHdBech32Testnet = exp.hdBech32Testnet.every(x => book.has(x)); }
  r.ok = Object.values(r).every(Boolean);
  return { checks: r, hdP2pkhMainnet: a.hdP2pkhMainnet, bookSha256: sha(JSON.stringify(a.book || [])), bookSize: (a.book || []).length, importedKeyAddresses: a.importedKeyAddresses };
}

function consoleSummary(res) {
  const all = (res.console || []).map(m => ({ ...m, text: scrub(m.text) }));
  const byLevel = {}; for (const m of all) byLevel[m.level] = (byLevel[m.level] || 0) + 1;
  const notable = [...new Set(all.filter(m => m.level !== 'log' && m.level !== 'info').map(m => `${m.level} [${String(m.phase).replace(/:pass\d$/, '')}] ${m.text.slice(0, 280)}`))];
  return { byLevel, notable: notable.slice(0, 60), notableCount: notable.length, stderr: res.stderrSummary };
}

// Serialize runs of the same wallet: NW.js "single-instance" lets a second concurrent instance hijack the first.
// The lock is a held loopback port, released automatically when this process exits.
async function acquireWalletLock() {
  const port = opt.wallet === 'freewallet' ? 47411 : 47412;
  for (let waited = 0; ; waited += 5) {
    const srv = net.createServer();
    const ok = await new Promise(r => { srv.once('error', () => r(false)); srv.listen(port, '127.0.0.1', () => r(true)); });
    if (ok) return srv;
    if (waited % 60 === 0) log(`waiting for another ${opt.wallet} harness run to finish (lock port ${port})`);
    await new Promise(r => setTimeout(r, 5000));
  }
}

async function main() {
  const lock = await acquireWalletLock();
  const app = prepareApp();
  log(`app copy ready (${app.info.binaryArch}, framework ${app.info.chromiumFramework.join(',')})`);
  const server = await startServer();
  const result = {
    harness: { version: HARNESS_VERSION, driver: 'inject_js_start/inject_js_end hooks in a harness-owned copy of the app; wallet functions called in the real page; network = local fixture server via WALLET_SERVER_INFO, all other hosts blocked by --host-resolver-rules and a dead --proxy-server' },
    meta: { wallet: opt.wallet, label: opt.label, startedAt: new Date().toISOString(), runDir: path.relative(HERE, runDir), app: app.info, extraChromiumArgs: opt.chromiumArgs || [], fixturesSha256: sha(fs.readFileSync(path.join(fixtureDir, `${opt.wallet}.json`))) },
  };

  // Fresh wallet from the fixed mnemonic.
  const fresh = await launch(app, 'fresh', path.join(runDir, 'ud-fresh'), server.port);
  result.meta.runtime = fresh.meta || null;
  result.meta.fatal = fresh.fatal || null;
  result.meta.console = consoleSummary(fresh);
  result.addresses = checkAddresses(fresh);
  result.cases = analyzeCases(fresh);

  // Optional: create the old-profile fixture (encrypted with the harness password) and keep it.
  let profileDir = opt.profile;
  if (opt.makeProfile) {
    const dest = opt['profile-out'] ? path.resolve(opt['profile-out']) : path.join(HERE, 'fixtures', `${opt.wallet}-old-profile`);
    if (fs.existsSync(dest)) throw new Error(`${dest} already exists; refusing to overwrite`);
    const ud = path.join(runDir, 'ud-make-profile');
    const mp = await launch(app, 'make-profile', ud, server.port);
    result.makeProfile = { ...(mp.profile || {}), fatal: mp.fatal || null, origin: mp.meta?.origin, process: mp.process };
    if (mp.profile && mp.profile.walletEncrypted === '1' && mp.process.exitCode === 0) {
      execFileSync('ditto', [ud, dest]);
      fs.writeFileSync(dest + '.meta.json', JSON.stringify({ createdBy: app.info, origin: mp.meta.origin, runtime: mp.meta, password: PASSWORD, createdAt: new Date().toISOString() }, null, 2) + '\n');
      result.makeProfile.savedTo = path.relative(HERE, dest);
      profileDir = dest;
    }
  }

  // Optional: reopen an old profile copy, unlock with the password, re-derive, re-sign.
  if (profileDir) {
    const ud = path.join(runDir, 'ud-profile');
    execFileSync('ditto', [profileDir, ud]);
    const pr = await launch(app, 'profile', ud, server.port);
    let expectOrigin = null;
    try { expectOrigin = JSON.parse(fs.readFileSync(profileDir + '.meta.json', 'utf8')).origin; } catch {}
    const pcases = analyzeCases(pr);
    const sameAsFresh = Object.keys(pcases).every(id => {
      const p = pcases[id], f = result.cases[id];
      if (!f || p.status !== f.status) return false;
      if (p.status !== 'ok') return true;
      return p.sha256 === f.sha256 || (!f.deterministic && !p.deterministic && p.verify?.ok && p.skeleton === f.skeleton);
    });
    result.profile = {
      source: path.relative(HERE, profileDir), origin: pr.meta?.origin, originMatchesProfile: expectOrigin ? pr.meta?.origin === expectOrigin : null,
      unlock: pr.unlock || null, fatal: pr.fatal || null,
      addresses: pr.addresses ? checkAddresses(pr) : null,
      cases: Object.fromEntries(Object.entries(pcases).map(([k, v]) => [k, { status: v.status, sha256: v.sha256, deterministic: v.deterministic, verifyOk: v.verify?.ok, error: v.error }])),
      signingSameAsFresh: sameAsFresh,
      console: consoleSummary(pr),
    };
    result.profile.ok = !!(pr.unlock && pr.unlock.unlocked && pr.unlock.wrongPasswordRejected === true && result.profile.addresses?.checks.ok && sameAsFresh);
  }
  server.srv.close();
  lock.close();
  result.meta.serverRequests = server.requests.reduce((o, r) => { const k = `${r.method} ${r.hit}`; o[k] = (o[k] || 0) + 1; return o; }, {});
  result.meta.serverMissPaths = [...new Set(server.requests.filter(r => r.hit === 'miss').map(r => `${r.method} ${r.path.replace(/[13bmnDt][a-km-zA-HJ-NP-Z1-9]{25,}|(bc|tb)1[a-z0-9]{20,}/g, '<addr>')}`))];
  result.meta.finishedAt = new Date().toISOString();

  const ids = Object.keys(result.cases);
  const ok = ids.filter(id => result.cases[id].status === 'ok' && result.cases[id].verify?.ok);
  const nondet = ids.filter(id => result.cases[id].status === 'ok' && !result.cases[id].deterministic);
  result.summary = { cases: ids.length, signedAndVerified: ok.length, failed: ids.filter(id => !ok.includes(id)), nondeterministic: nondet, addressesOk: result.addresses.checks.ok, profileOk: result.profile ? result.profile.ok : null, runtime: result.meta.runtime ? `nw ${result.meta.runtime.nw} ${result.meta.runtime.nwFlavor} / chromium ${result.meta.runtime.chromium} / node ${result.meta.runtime.node} / ${result.meta.runtime.arch}` : 'no runtime info' };

  fs.mkdirSync(path.join(resultDir, 'runs'), { recursive: true });
  const body = JSON.stringify(result, null, 2) + '\n';
  if (body.includes(keyFile.mnemonic)) throw new Error('refusing to write results: key material leaked into result body');
  fs.writeFileSync(path.join(resultDir, 'runs', `${opt.wallet}-${opt.label}-${stamp}.json`), body);
  fs.writeFileSync(path.join(resultDir, `${opt.wallet}-${opt.label}.json`), body);
  const s = result.summary;
  log(`${s.runtime}`);
  log(`cases ${s.signedAndVerified}/${s.cases} signed and verified; nondeterministic: ${s.nondeterministic.length ? s.nondeterministic.join(', ') : 'none'}; addresses ${s.addressesOk ? 'ok' : 'MISMATCH'}; profile ${s.profileOk === null ? 'not run' : (s.profileOk ? 'ok' : 'FAILED')}`);
  if (s.failed.length) log('failed: ' + s.failed.join(', '));
  log(`wrote ${path.join(resultDir, `${opt.wallet}-${opt.label}.json`)}`);
  log(`next: node compare.mjs ${opt.wallet} before ${opt.label === 'before' ? 'after' : opt.label}`);
}
main().catch(e => { console.error(scrub(e.stack || e)); process.exit(1); });
