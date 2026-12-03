import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const STATUSES = new Set(['PASS', 'FAIL', 'SKIP']);

export function parseArgs(argv) {
  const out = {
    full: false,
    confirmTimeoutMinutes: 90,
    config: path.resolve('release-check/config.json'),
    outputRoot: path.resolve('tmp/release-check'),
  };
  const valueOptions = new Set([
    '--app', '--previous', '--assets', '--config', '--output-root',
    '--testnet-secret', '--testnet-password', '--confirm-timeout-minutes',
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--full') out.full = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (valueOptions.has(arg)) {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`${arg} requires a value`);
      const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      out[key] = argv[++i];
    } else throw new Error(`unknown option: ${arg}`);
  }
  if (out.help) return out;
  if (!out.app) throw new Error('--app is required');
  for (const key of ['app', 'previous', 'assets', 'config', 'outputRoot', 'testnetSecret', 'testnetPassword']) {
    if (out[key]) out[key] = path.resolve(out[key]);
  }
  const timeout = Number(out.confirmTimeoutMinutes);
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('--confirm-timeout-minutes must be positive');
  out.confirmTimeoutMinutes = timeout;
  if (out.full && (!out.testnetSecret || !out.testnetPassword)) {
    throw new Error('--full requires --testnet-secret and --testnet-password');
  }
  return out;
}

export function utcStamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

export function check(name, status, detail = '', evidence = []) {
  if (!STATUSES.has(status)) throw new Error(`invalid status ${status}`);
  return { name, status, detail: String(detail || ''), evidence: evidence.map(String) };
}

export function stage(name, checks, detail = '') {
  const status = checks.some((c) => c.status === 'FAIL') ? 'FAIL'
    : checks.some((c) => c.status === 'PASS') ? 'PASS' : 'SKIP';
  return { name, status, detail, checks };
}

function md(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

export function renderReport(meta, stages) {
  const totals = { PASS: 0, FAIL: 0, SKIP: 0 };
  for (const s of stages) for (const c of s.checks) totals[c.status]++;
  const lines = [
    '# FreeWallet release check',
    '',
    `- Started: ${meta.startedAt}`,
    `- Finished: ${meta.finishedAt || 'in progress'}`,
    `- App: ${meta.app}`,
    `- Mode: ${meta.full ? 'full' : 'quick'}`,
    `- Result: ${totals.FAIL ? 'FAIL' : 'PASS'}`,
    `- Checks: ${totals.PASS} PASS, ${totals.FAIL} FAIL, ${totals.SKIP} SKIP`,
    '',
  ];
  for (const s of stages) {
    lines.push(`## ${s.name}: ${s.status}`, '');
    if (s.detail) lines.push(s.detail, '');
    lines.push('| Check | Result | Detail |', '|---|---:|---|');
    for (const c of s.checks) lines.push(`| ${md(c.name)} | ${c.status} | ${md(c.detail)} |`);
    const evidence = s.checks.flatMap((c) => c.evidence.map((e) => `${c.name}: ${e}`));
    if (evidence.length) {
      lines.push('', 'Evidence:', '');
      for (const item of evidence) lines.push(`- ${item}`);
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

export function parseNodeTestSummary(output) {
  const get = (label) => Number((output.match(new RegExp(`^# ${label} (\\d+)$`, 'm')) || [])[1] || 0);
  return { tests: get('tests'), pass: get('pass'), fail: get('fail'), skipped: get('skipped'), cancelled: get('cancelled') };
}

function canonicalAddressResult(result) {
  return JSON.stringify({
    checks: result.addresses?.checks,
    addresses: result.addresses?.hdP2pkhMainnet,
    book: result.addresses?.bookSha256,
  });
}

function caseError(c) {
  return String((c.console && c.console[0]) || c.error || '').split('\n')[0].replace(/chrome-extension:\/\/[a-z]+/g, 'ext').slice(0, 200);
}

export function compareSigningResults(a, b) {
  const problems = [];
  const notes = [];
  if (a.meta?.fixturesSha256 !== b.meta?.fixturesSha256) problems.push('fixture hashes differ');
  if (a.meta?.fatal || b.meta?.fatal) problems.push(`fatal result: ${a.meta?.fatal || b.meta?.fatal}`);
  const ids = [...new Set([...Object.keys(a.cases || {}), ...Object.keys(b.cases || {})])];
  for (const id of ids) {
    const x = a.cases?.[id];
    const y = b.cases?.[id];
    if (!x || !y) { problems.push(`${id}: missing result`); continue; }
    // Match tests/signing-harness/compare.mjs: a case that fails with the same error in both builds is not a regression.
    if (x.status !== 'ok' && x.status === y.status && caseError(x) === caseError(y)) { notes.push(`${id}: fails the same way in both builds (${caseError(y)})`); continue; }
    if (x.status !== 'ok' || y.status !== 'ok') { problems.push(`${id}: ${x.status}/${y.status}`); continue; }
    if (!x.verify?.ok || !y.verify?.ok) { problems.push(`${id}: signature verification failed`); continue; }
    if (x.deterministic !== y.deterministic) { problems.push(`${id}: determinism changed`); continue; }
    if (x.deterministic && x.sha256 !== y.sha256) problems.push(`${id}: signed bytes differ`);
    if (!x.deterministic && x.fn === 'signMessage' && (!x.verify2 || !y.verify2)) problems.push(`${id}: repeated message signature failed`);
    if (!x.deterministic && x.fn !== 'signMessage' && x.skeleton !== y.skeleton) problems.push(`${id}: transaction skeleton differs`);
  }
  if (canonicalAddressResult(a) !== canonicalAddressResult(b)) problems.push('wallet addresses differ');
  for (const [label, result] of [['previous', a], ['new', b]]) {
    if (!result.profile?.ok) problems.push(`${label} old-wallet profile check failed`);
  }
  return { ok: problems.length === 0, cases: ids.length, problems, notes };
}

export function parseChecksumFile(text) {
  const entries = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    const match = raw.match(/^([a-fA-F0-9]{64})\s+[ *]?(.+)$/);
    if (!match) throw new Error(`invalid checksums.txt line ${index + 1}`);
    const name = match[2];
    if (path.isAbsolute(name) || name.split(/[\\/]/).includes('..')) throw new Error(`unsafe checksum path: ${name}`);
    entries.push({ hash: match[1].toLowerCase(), name });
  }
  return entries;
}

export async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifyChecksums(assetsDir, checksumText, files) {
  const entries = parseChecksumFile(checksumText);
  const expectedNames = files.filter((name) => name !== 'checksums.txt').sort();
  const listedNames = entries.map((entry) => entry.name).sort();
  const problems = [];
  if (JSON.stringify(expectedNames) !== JSON.stringify(listedNames)) {
    const missing = expectedNames.filter((name) => !listedNames.includes(name));
    const extra = listedNames.filter((name) => !expectedNames.includes(name));
    if (missing.length) problems.push(`not listed: ${missing.join(', ')}`);
    if (extra.length) problems.push(`listed but absent: ${extra.join(', ')}`);
  }
  for (const entry of entries) {
    const file = path.join(assetsDir, entry.name);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    const actual = await sha256File(file);
    if (actual !== entry.hash) problems.push(`${entry.name}: expected ${entry.hash}, got ${actual}`);
  }
  return { ok: problems.length === 0, checked: entries.length, problems };
}

export function extractDocumentVersion(text) {
  const head = text.split(/\r?\n/).slice(0, 12).join('\n');
  return (head.match(/\b(?:version\s*)?v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i) || [])[1] || null;
}

export function extractIssDefaultVersion(text) {
  return (text.match(/^\s*#define\s+AppVersion\s+"([^"]+)"/m) || [])[1] || null;
}

export function compareVersions(expected, sources) {
  const problems = [];
  for (const [name, value] of Object.entries(sources)) {
    if (value != null && value !== expected) problems.push(`${name} is ${value}, expected ${expected}`);
  }
  return { ok: problems.length === 0, expected, sources, problems };
}

export function extractNwVersion(buildSource) {
  return (buildSource.match(/DEFAULT_NW_VERSION\s*=\s*["']([^"']+)["']/) || [])[1] || null;
}

function versionParts(value) {
  return String(value).replace(/^v/, '').split(/[.-]/).map((p) => /^\d+$/.test(p) ? Number(p) : p);
}

export function compareSemver(a, b) {
  const av = versionParts(a), bv = versionParts(b);
  for (let i = 0; i < Math.max(av.length, bv.length); i++) {
    const x = av[i] ?? 0, y = bv[i] ?? 0;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    return String(x).localeCompare(String(y));
  }
  return 0;
}

export function latestNwVersion(data) {
  const candidates = [];
  if (typeof data?.latest === 'string') candidates.push(data.latest);
  if (typeof data?.stable === 'string') candidates.push(data.stable);
  if (Array.isArray(data?.versions)) {
    for (const item of data.versions) candidates.push(typeof item === 'string' ? item : item?.version);
  }
  for (const key of Object.keys(data || {})) if (/^v?\d+\.\d+\.\d+$/.test(key)) candidates.push(key);
  return candidates.filter(Boolean).map((v) => String(v).replace(/^v/, '')).sort(compareSemver).at(-1) || null;
}

export function assessAudit(audit) {
  const vulnerabilities = Object.values(audit?.vulnerabilities || {});
  const blocking = vulnerabilities.filter((v) => ['high', 'critical'].includes(v.severity) && (v.fixAvailable === true || (v.fixAvailable && typeof v.fixAvailable === 'object')));
  const counts = audit?.metadata?.vulnerabilities || {};
  return {
    ok: blocking.length === 0,
    blocking: blocking.map((v) => ({ name: v.name, severity: v.severity, fixAvailable: v.fixAvailable })),
    counts,
    total: vulnerabilities.length,
  };
}

function readVarInt(buffer, offset) {
  if (offset >= buffer.length) throw new Error('truncated varint');
  const first = buffer[offset];
  if (first < 0xfd) return { value: first, size: 1 };
  const size = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
  if (offset + 1 + size > buffer.length) throw new Error('truncated varint');
  if (size === 2) return { value: buffer.readUInt16LE(offset + 1), size: 3 };
  if (size === 4) return { value: buffer.readUInt32LE(offset + 1), size: 5 };
  const value = Number(buffer.readBigUInt64LE(offset + 1));
  if (!Number.isSafeInteger(value)) throw new Error('varint exceeds safe integer');
  return { value, size: 9 };
}

function take(buffer, state, size, label) {
  if (state.offset + size > buffer.length) throw new Error(`truncated ${label}`);
  const result = buffer.subarray(state.offset, state.offset + size);
  state.offset += size;
  return result;
}

export function parseBitcoinTransaction(hex) {
  if (typeof hex !== 'string' || !hex.length || hex.length % 2 || !/^[0-9a-f]+$/i.test(hex)) throw new Error('transaction must be even-length hex');
  const buffer = Buffer.from(hex, 'hex');
  const state = { offset: 0 };
  const version = take(buffer, state, 4, 'version').readInt32LE();
  let segwit = false;
  if (buffer[state.offset] === 0 && buffer[state.offset + 1] !== 0) { segwit = true; state.offset += 2; }
  const inputCountVar = readVarInt(buffer, state.offset); state.offset += inputCountVar.size;
  if (!inputCountVar.value) throw new Error('transaction has no inputs');
  const inputs = [];
  for (let i = 0; i < inputCountVar.value; i++) {
    const txid = Buffer.from(take(buffer, state, 32, 'input txid')).reverse().toString('hex');
    const vout = take(buffer, state, 4, 'input vout').readUInt32LE();
    const scriptSize = readVarInt(buffer, state.offset); state.offset += scriptSize.size;
    const script = take(buffer, state, scriptSize.value, 'input script').toString('hex');
    const sequence = take(buffer, state, 4, 'input sequence').readUInt32LE();
    inputs.push({ txid, vout, script, sequence });
  }
  const outputCountVar = readVarInt(buffer, state.offset); state.offset += outputCountVar.size;
  if (!outputCountVar.value) throw new Error('transaction has no outputs');
  const outputs = [];
  for (let i = 0; i < outputCountVar.value; i++) {
    const value = take(buffer, state, 8, 'output value').readBigUInt64LE();
    const scriptSize = readVarInt(buffer, state.offset); state.offset += scriptSize.size;
    const script = take(buffer, state, scriptSize.value, 'output script').toString('hex');
    outputs.push({ value, script });
  }
  if (segwit) {
    for (let i = 0; i < inputs.length; i++) {
      const count = readVarInt(buffer, state.offset); state.offset += count.size;
      for (let n = 0; n < count.value; n++) {
        const size = readVarInt(buffer, state.offset); state.offset += size.size;
        take(buffer, state, size.value, 'witness');
      }
    }
  }
  const locktime = take(buffer, state, 4, 'locktime').readUInt32LE();
  if (state.offset !== buffer.length) throw new Error(`trailing transaction bytes: ${buffer.length - state.offset}`);
  return { version, segwit, inputs, outputs, locktime, bytes: buffer.length };
}

export function composedTransactionHex(response) {
  const result = response?.result;
  if (typeof result === 'string') return result;
  if (typeof result?.rawtransaction === 'string') return result.rawtransaction;
  if (typeof result?.unsigned_tx_hex === 'string') return result.unsigned_tx_hex;
  return null;
}

export function validateComposedTransaction(response) {
  const hex = composedTransactionHex(response);
  if (!hex) return { ok: false, error: response?.error ? String(response.error) : 'response has no unsigned transaction' };
  try {
    const transaction = parseBitcoinTransaction(hex);
    return { ok: true, bytes: transaction.bytes, inputs: transaction.inputs.length, outputs: transaction.outputs.length, segwit: transaction.segwit };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

export function classifyComposeResponse(response) {
  const valid = validateComposedTransaction(response);
  if (valid.ok) return { status: 'PASS', detail: `${valid.bytes} byte unsigned transaction, ${valid.inputs} input(s), ${valid.outputs} output(s)` };
  const message = String(response?.error?.message || response?.error || valid.error || 'unknown refusal');
  const ownData = /(insufficient|balance|not owned|no such asset|unknown asset|zero dividend|no UTXO|not enough|address.*does not|asset.*does not exist|no spendable|not issuer|cannot issue|already locked|asset.*locked)/i.test(message);
  return { status: ownData ? 'SKIP' : 'FAIL', detail: message.slice(0, 500) };
}

// Build the testnet rows in the operator's priority order; every source comes from config.testnet.sources.
export function testnetJobs(testnet, asset) {
  const s = testnet.sources || {};
  const token = testnet.tokenAsset;
  const quantity = String(testnet.tokenQuantity);
  const others = (source) => [s.legacy, s.segwit, s.taproot].filter((a) => a && a !== source);
  // MPMA carries Counterparty assets only, and the source may not be a destination, so it sends one token to two other wallet addresses.
  const multi = (source) => others(source).slice(0, 2).map((d) => `${d},${token},${quantity}`).join('\n');
  const btc = (value) => String(value);
  return [
    { name: 'multi send Taproot', source: s.taproot, kind: 'multi', open: '#action-send', fields: [['@multi', ''], ['#send-list', multi(s.taproot)]], counterparty: true },
    { name: 'BTC send Taproot', source: s.taproot, kind: 'single', sats: Math.round(Number(testnet.amounts.taprootBtcSend) * 1e8), open: '#action-send', fields: [['#destination-address', others(s.taproot)[0]], ['#token-name-select', 'BTC'], ['#amount', btc(testnet.amounts.taprootBtcSend)]], counterparty: false },
    { name: 'token send', source: s.legacy, kind: 'single', open: '#action-send', fields: [['#destination-address', others(s.legacy)[0]], ['#token-name-select', token], ['#amount', quantity]], counterparty: true },
    { name: 'issuance', source: s.legacy, kind: 'single', open: '#action-asset-create', fields: [['#token-type', 'Numeric'], ['#token-name', asset], ['#token-amount', '1'], ['#token-description', 'release check']], counterparty: true, expectAsset: asset },
    { name: 'Taproot envelope', source: s.taproot, kind: 'envelope', open: '#action-broadcast-message', fields: [['#broadcast-message', 'release check taproot envelope'], ['#data-encoding', 'taproot']], txCount: 2, counterparty: true },
    { name: 'multi send legacy', source: s.legacy, kind: 'multi', open: '#action-send', fields: [['@multi', ''], ['#send-list', multi(s.legacy)]], counterparty: true },
    { name: 'multi send Segwit', source: s.segwit, kind: 'multi', open: '#action-send', fields: [['@multi', ''], ['#send-list', multi(s.segwit)]], counterparty: true },
    { name: 'broadcast', source: s.legacy, kind: 'single', open: '#action-broadcast-message', fields: [['#broadcast-message', 'release check']], counterparty: true },
    { name: 'BTC send', source: s.legacy, kind: 'single', sats: Math.round(Number(testnet.amounts.btcSend) * 1e8), open: '#action-send', fields: [['#destination-address', others(s.legacy)[0]], ['#token-name-select', 'BTC'], ['#amount', btc(testnet.amounts.btcSend)]], counterparty: false },
  ].filter((job) => job.source);
}

export const DMG_KINDS = Object.freeze(['osx64', 'osxarm64']);

export function expectedDmgNames(appName) {
  return { osx64: `${appName}.osx64.dmg`, osxarm64: `${appName}.osxarm64.dmg` };
}

// Select the two release DMGs by exact name; any missing or other .dmg is a problem.
export function selectDmgs(files, appName) {
  const wanted = expectedDmgNames(appName);
  const dmgs = files.filter((name) => name.toLowerCase().endsWith('.dmg'));
  const selected = [];
  const problems = [];
  for (const kind of DMG_KINDS) {
    if (dmgs.includes(wanted[kind])) selected.push({ kind, name: wanted[kind] });
    else problems.push(`missing ${wanted[kind]}`);
  }
  for (const name of dmgs) if (!Object.values(wanted).includes(name)) problems.push(`unexpected DMG ${name}`);
  return { ok: !problems.length, selected, problems };
}

export function parseLipoArchs(output) {
  return String(output || '').trim().split(/\s+/).filter(Boolean);
}

// Require x86_64 + arm64 for the universal DMG and exactly arm64 for the Apple Silicon DMG.
export function checkDmgArchs(kind, archs) {
  const list = Array.isArray(archs) ? archs : parseLipoArchs(archs);
  const got = [...list].sort().join(' ');
  const want = kind === 'osx64' ? 'arm64 x86_64' : 'arm64';
  return { ok: got === want, got: list.join(' ') || 'none', expected: kind === 'osx64' ? 'x86_64 arm64' : 'arm64' };
}
