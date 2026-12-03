const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

let lib;
test.before(async () => { lib = await import('../release-check/lib.mjs'); });

test('argument parsing supports quick and full modes', () => {
  const quick = lib.parseArgs(['--app', 'build/FreeWallet.app', '--assets', 'assets']);
  assert.equal(quick.full, false);
  assert.match(quick.app, /build\/FreeWallet\.app$/);
  const full = lib.parseArgs(['--app', 'a.app', '--full', '--testnet-secret', 's', '--testnet-password', 'p', '--confirm-timeout-minutes', '45']);
  assert.equal(full.full, true);
  assert.equal(full.confirmTimeoutMinutes, 45);
  assert.throws(() => lib.parseArgs(['--app', 'a.app', '--full']), /requires/);
  assert.throws(() => lib.parseArgs(['--wat']), /unknown option/);
});

test('report writing includes every result and summary', () => {
  const stages = [lib.stage('one', [lib.check('a', 'PASS', 'ok'), lib.check('b', 'SKIP', 'none')]), lib.stage('two', [lib.check('c', 'FAIL', 'bad')])];
  const report = lib.renderReport({ startedAt: 'x', finishedAt: 'y', app: 'a.app', full: false }, stages);
  assert.match(report, /Result: FAIL/);
  assert.match(report, /1 PASS, 1 FAIL, 1 SKIP/);
  assert.match(report, /\| c \| FAIL \| bad \|/);
});

test('node test counts are parsed', () => {
  assert.deepEqual(lib.parseNodeTestSummary('# tests 12\n# pass 10\n# fail 1\n# cancelled 0\n# skipped 1\n'), { tests: 12, pass: 10, fail: 1, skipped: 1, cancelled: 0 });
});

function signingResult(hash = 'aa', profileOk = true) {
  return {
    meta: { fixturesSha256: 'fixture' },
    addresses: { checks: { ok: true }, hdP2pkhMainnet: ['1x'], bookSha256: 'book' },
    cases: {
      tx: { status: 'ok', deterministic: true, sha256: hash, verify: { ok: true }, fn: 'signTransaction' },
      msg: { status: 'ok', deterministic: false, verify: { ok: true }, verify2: true, fn: 'signMessage' },
    },
    profile: { ok: profileOk },
  };
}

test('signing result comparison catches bytes and profile failures', () => {
  assert.equal(lib.compareSigningResults(signingResult(), signingResult()).ok, true);
  const bytes = lib.compareSigningResults(signingResult(), signingResult('bb'));
  assert.equal(bytes.ok, false);
  assert.match(bytes.problems.join(' '), /signed bytes differ/);
  assert.equal(lib.compareSigningResults(signingResult(), signingResult('aa', false)).ok, false);
  const failing = (error) => { const r = signingResult(); r.cases.bad = { status: 'error', error, fn: 'signTransaction' }; return r; };
  const same = lib.compareSigningResults(failing('Invalid state'), failing('Invalid state'));
  assert.equal(same.ok, true);
  assert.match(same.notes.join(' '), /fails the same way/);
  assert.equal(lib.compareSigningResults(failing('Invalid state'), failing('Other error')).ok, false);
  assert.equal(lib.compareSigningResults(signingResult(), failing('Invalid state')).ok, false);
});

test('checksum parsing and verification reject mismatch and unsafe paths', async () => {
  const root = path.resolve(__dirname, '..');
  const data = fs.readFileSync(path.join(root, 'package.json'));
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  const good = await lib.verifyChecksums(root, `${hash}  package.json\n`, ['package.json', 'checksums.txt']);
  assert.equal(good.ok, true);
  const bad = await lib.verifyChecksums(root, `${'0'.repeat(64)}  package.json\n`, ['package.json', 'checksums.txt']);
  assert.equal(bad.ok, false);
  assert.throws(() => lib.parseChecksumFile(`${hash}  ../package.json\n`), /unsafe/);
});

test('version helpers compare package, plist, docs, iss and NW.js', () => {
  assert.equal(lib.extractDocumentVersion('# Notes\nVersion 2.1.0 - today'), '2.1.0');
  assert.equal(lib.extractIssDefaultVersion('#define AppVersion "2.1.0"'), '2.1.0');
  assert.equal(lib.compareVersions('2.1.0', { plist: '2.1.0', notes: '2.0.0' }).ok, false);
  assert.equal(lib.extractNwVersion('const DEFAULT_NW_VERSION = "0.121.0";'), '0.121.0');
  assert.equal(lib.latestNwVersion({ versions: [{ version: 'v0.120.0' }, { version: 'v0.121.0' }] }), '0.121.0');
  assert.equal(lib.compareSemver('0.121.0', '0.120.0'), 1);
});

test('audit assessment blocks fixable high and critical only', () => {
  const audit = { vulnerabilities: {
    a: { name: 'a', severity: 'high', fixAvailable: false },
    b: { name: 'b', severity: 'critical', fixAvailable: { name: 'b', version: '2' } },
    c: { name: 'c', severity: 'moderate', fixAvailable: true },
  }, metadata: { vulnerabilities: { high: 1, critical: 1, moderate: 1 } } };
  const result = lib.assessAudit(audit);
  assert.equal(result.ok, false);
  assert.deepEqual(result.blocking.map((v) => v.name), ['b']);
});

const minimalTx = [
  '01000000',
  '01',
  '00'.repeat(32),
  '00000000',
  '00',
  'ffffffff',
  '01',
  '0100000000000000',
  '01',
  '51',
  '00000000',
].join('');

test('transaction validation parses a composed unsigned transaction', () => {
  const parsed = lib.parseBitcoinTransaction(minimalTx);
  assert.equal(parsed.inputs.length, 1);
  assert.equal(parsed.outputs.length, 1);
  assert.equal(parsed.outputs[0].value, 1n);
  assert.equal(lib.validateComposedTransaction({ result: { rawtransaction: minimalTx } }).ok, true);
  assert.throws(() => lib.parseBitcoinTransaction(minimalTx + '00'), /trailing/);
});

test('compose response classification distinguishes address data refusals', () => {
  assert.equal(lib.classifyComposeResponse({ result: { rawtransaction: minimalTx } }).status, 'PASS');
  assert.equal(lib.classifyComposeResponse({ error: { message: 'insufficient balance' } }).status, 'SKIP');
  assert.equal(lib.classifyComposeResponse({ error: { message: 'internal server error' } }).status, 'FAIL');
});

test('testnet rows follow the priority order and never send from or to the source in a multi send', async () => {
  const config = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../release-check/config.json'), 'utf8')).testnet;
  const jobs = lib.testnetJobs(config, 'A1000000000000000001');
  assert.deepEqual(jobs.slice(0, 7).map((j) => j.name), ['multi send Taproot', 'BTC send Taproot', 'token send', 'issuance', 'Taproot envelope', 'multi send legacy', 'multi send Segwit']);
  const allowed = new Set(Object.values(config.sources));
  for (const job of jobs) {
    assert.ok(allowed.has(job.source), job.name);
    assert.ok(!(config.forbiddenSources || []).includes(job.source), job.name);
    const list = job.fields.find(([s]) => s === '#send-list');
    if (list) {
      const rows = list[1].split('\n').map((line) => line.split(','));
      assert.equal(rows.length, 2);
      for (const [address, asset] of rows) { assert.notEqual(address, job.source); assert.notEqual(asset, 'BTC'); }
    }
  }
  assert.equal(config.bip39, true);
});

test('DMG selection expects exactly the osx64 and osxarm64 DMGs', async () => {
  const lib = await import('../release-check/lib.mjs');
  const ok = lib.selectDmgs(['FreeWallet.osx64.dmg', 'FreeWallet.osxarm64.dmg', 'checksums.txt'], 'FreeWallet');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.selected.map((d) => d.kind), ['osx64', 'osxarm64']);
  assert.deepEqual(ok.selected.map((d) => d.name), ['FreeWallet.osx64.dmg', 'FreeWallet.osxarm64.dmg']);
});

test('DMG selection fails and names a missing osxarm64 DMG', async () => {
  const lib = await import('../release-check/lib.mjs');
  const only = lib.selectDmgs(['FreeWallet.osx64.dmg'], 'FreeWallet');
  assert.equal(only.ok, false);
  assert.deepEqual(only.problems, ['missing FreeWallet.osxarm64.dmg']);
  assert.deepEqual(lib.selectDmgs(['FreeWallet.osxarm64.dmg'], 'FreeWallet').problems, ['missing FreeWallet.osx64.dmg']);
  assert.equal(lib.selectDmgs([], 'FreeWallet').problems.length, 2);
});

test('DMG selection fails on an extra or misnamed DMG', async () => {
  const lib = await import('../release-check/lib.mjs');
  const extra = lib.selectDmgs(['FreeWallet.osx64.dmg', 'FreeWallet.osxarm64.dmg', 'Other.dmg'], 'FreeWallet');
  assert.equal(extra.ok, false);
  assert.deepEqual(extra.problems, ['unexpected DMG Other.dmg']);
  assert.equal(lib.selectDmgs(['FreeWallet.dmg', 'FreeWallet.osxarm64.dmg'], 'FreeWallet').ok, false);
});

test('DMG architecture rule wants universal for osx64 and arm64 only for osxarm64', async () => {
  const lib = await import('../release-check/lib.mjs');
  assert.equal(lib.checkDmgArchs('osx64', 'x86_64 arm64\n').ok, true);
  assert.equal(lib.checkDmgArchs('osx64', 'arm64 x86_64').ok, true);
  assert.equal(lib.checkDmgArchs('osx64', 'arm64').ok, false);
  assert.equal(lib.checkDmgArchs('osx64', 'x86_64').ok, false);
  assert.equal(lib.checkDmgArchs('osxarm64', 'arm64\n').ok, true);
  assert.equal(lib.checkDmgArchs('osxarm64', 'x86_64 arm64').ok, false);
  assert.equal(lib.checkDmgArchs('osxarm64', '').ok, false);
  assert.deepEqual(lib.parseLipoArchs('x86_64 arm64\n'), ['x86_64', 'arm64']);
});
