#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  assessAudit, check, checkDmgArchs, compareSemver, compareSigningResults, compareVersions,
  extractDocumentVersion, extractIssDefaultVersion, extractNwVersion,
  latestNwVersion, parseArgs, parseNodeTestSummary, renderReport, stage,
  selectDmgs, utcStamp, verifyChecksums,
} from './lib.mjs';

const APP_NAME = 'FreeWallet';
const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const HELP = `Usage: npm run release-check -- --app <built .app> [options]

Options:
  --previous <app>                Previous release for signing comparison
  --assets <dir>                  Release files directory
  --full                          Include testnet signing and broadcast checks
  --testnet-secret <0600 file>    Testnet wallet passphrase file
  --testnet-password <0600 file>  Testnet wallet password file
  --confirm-timeout-minutes <n>   Confirmation timeout, default 90
  --config <file>                 Config file, default release-check/config.json
  --output-root <dir>             Report parent, default tmp/release-check
`;

function commandText(result) {
  return `${result.stdout || ''}${result.stderr || ''}`.trim();
}

async function command(file, args, options = {}) {
  try {
    const result = await execFileAsync(file, args, {
      cwd: ROOT,
      timeout: options.timeout ?? 120_000,
      maxBuffer: options.maxBuffer ?? 20 * 1024 * 1024,
      env: options.env || process.env,
      encoding: 'utf8',
    });
    return { ok: true, code: 0, ...result };
  } catch (error) {
    return {
      ok: false,
      code: Number.isInteger(error.code) ? error.code : null,
      signal: error.signal || null,
      stdout: error.stdout || '',
      stderr: error.stderr || error.message,
    };
  }
}

function nodeScript(script, args, options) {
  return command(process.execPath, [script, ...args], options);
}

function statMode(file) {
  return fs.statSync(file).mode & 0o777;
}

function requireFile(file, label) {
  if (!fs.existsSync(file)) throw new Error(`${label} does not exist: ${file}`);
}

// List the uploadable assets the way release/checksums.sh does: top-level, non-hidden regular files.
// RELEASE-NOTES.md is the release body, not an uploaded asset, so it is not expected in checksums.txt.
function listAssetFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name !== 'RELEASE-NOTES.md')
    .map((entry) => entry.name)
    .sort();
}

// Stop the app pid the driver recorded at spawn if the driver itself was killed before stopping it.
function stopRecordedApp(pidFile) {
  if (!fs.existsSync(pidFile)) return;
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(pid, 0); } catch { return; }
  try { process.kill(pid, 'SIGTERM'); console.log(`stopped leftover app pid ${pid}`); } catch {}
}

function firstLine(text) {
  return String(text || '').split(/\r?\n/).find(Boolean) || '';
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) { console.error(error.message); console.error(HELP); process.exitCode = 2; return; }
  if (options.help) { console.log(HELP); return; }

  requireFile(options.app, 'app');
  requireFile(options.config, 'config');
  if (!options.app.endsWith('.app') || !fs.statSync(options.app).isDirectory()) throw new Error('--app must name a .app directory');
  if (options.previous) requireFile(options.previous, 'previous app');
  if (options.assets) requireFile(options.assets, 'assets directory');
  if (options.full) {
    for (const [file, label] of [[options.testnetSecret, 'testnet secret'], [options.testnetPassword, 'testnet password']]) {
      requireFile(file, label);
      if (statMode(file) !== 0o600) throw new Error(`${label} file must have mode 0600`);
    }
  }

  const runDir = path.join(options.outputRoot, utcStamp());
  fs.mkdirSync(runDir, { recursive: true });
  const reportFile = path.join(runDir, 'REPORT.md');
  const meta = { startedAt: new Date().toISOString(), app: options.app, full: options.full };
  const stages = [];
  const write = () => fs.writeFileSync(reportFile, renderReport(meta, stages));
  write();
  console.log(`release check output: ${runDir}`);

  async function addStage(name, fn) {
    console.log(`starting ${name}`);
    try { stages.push(await fn()); }
    catch (error) { stages.push(stage(name, [check('stage execution', 'FAIL', error.stack || error.message)])); }
    write();
    console.log(`${name}: ${stages.at(-1).status}`);
  }

  await addStage('unit', async () => {
    const npmCli = process.env.npm_execpath;
    const result = npmCli
      ? await command(process.execPath, [npmCli, 'test'], { timeout: 600_000 })
      : await command('npm', ['test'], { timeout: 600_000 });
    const output = commandText(result);
    fs.writeFileSync(path.join(runDir, 'unit.log'), output + '\n');
    const counts = parseNodeTestSummary(output);
    const ok = result.ok && counts.fail === 0 && counts.tests > 0;
    return stage('unit', [check('npm test', ok ? 'PASS' : 'FAIL', `${counts.pass}/${counts.tests} passed, ${counts.fail} failed, ${counts.skipped} skipped`, [firstLine(result.stderr)])]);
  });

  await addStage('signing', async () => {
    if (!options.previous) return stage('signing', [check('previous versus new app', 'SKIP', '--previous was not supplied')]);
    const harness = path.join(ROOT, 'tests/signing-harness/harness.mjs');
    const results = path.join(runDir, 'signing-results');
    const profile = path.join(runDir, 'previous-profile');
    const work = path.join(runDir, 'signing-work');
    const fixtures = path.join(runDir, 'signing-fixtures');
    fs.mkdirSync(results, { recursive: true });
    const generated = await nodeScript(path.join(ROOT, 'tests/signing-harness/make-fixtures.mjs'), ['--app', options.previous, '--output-dir', fixtures, '--wallet', 'freewallet'], { timeout: 120_000 });
    fs.writeFileSync(path.join(runDir, 'signing-fixtures.log'), commandText(generated) + '\n');
    if (!generated.ok) return stage('signing', [check('offline fixtures', 'FAIL', firstLine(commandText(generated)))]);
    const previous = await nodeScript(harness, ['--app', options.previous, '--label', 'previous', '--wallet', 'freewallet', '--make-profile', '--profile-out', profile, '--result-dir', results, '--work-dir', work, '--fixture-dir', fixtures], { timeout: 720_000 });
    fs.writeFileSync(path.join(runDir, 'signing-previous.log'), commandText(previous) + '\n');
    if (!previous.ok) return stage('signing', [check('previous app harness', 'FAIL', firstLine(commandText(previous))) ]);
    const current = await nodeScript(harness, ['--app', options.app, '--label', 'current', '--wallet', 'freewallet', '--profile', profile, '--result-dir', results, '--work-dir', work, '--fixture-dir', fixtures], { timeout: 720_000 });
    fs.writeFileSync(path.join(runDir, 'signing-current.log'), commandText(current) + '\n');
    if (!current.ok) return stage('signing', [check('new app harness', 'FAIL', firstLine(commandText(current))) ]);
    const a = JSON.parse(fs.readFileSync(path.join(results, 'freewallet-previous.json'), 'utf8'));
    const b = JSON.parse(fs.readFileSync(path.join(results, 'freewallet-current.json'), 'utf8'));
    const comparison = compareSigningResults(a, b);
    return stage('signing', [
      check('deterministic signed bytes', comparison.ok ? 'PASS' : 'FAIL', `${comparison.cases} cases compared, ${comparison.notes.length} failing identically in both builds`, [...comparison.problems, ...comparison.notes]),
      check('old-wallet profile', a.profile?.ok && b.profile?.ok ? 'PASS' : 'FAIL', 'unlock, addresses, and signing match'),
      check('Bitcoin message signatures', Object.values(b.cases || {}).filter((c) => c.fn === 'signMessage').every((c) => c.verify?.ok) ? 'PASS' : 'FAIL', 'verified under the Bitcoin message prefix'),
    ]);
  });

  console.log('starting pages and compose');
  try {
    const output = path.join(runDir, 'app-check.json');
    const args = ['--app', options.app, '--config', options.config, '--output', output, '--work-dir', path.join(runDir, 'app-work')];
    const result = await nodeScript(path.join(ROOT, 'release-check/app-check.mjs'), args, { timeout: 1_800_000 });
    if (result.signal) stopRecordedApp(path.join(runDir, 'app-work', 'app.pid'));
    fs.writeFileSync(path.join(runDir, 'app-check.log'), commandText(result) + '\n');
    if (!fs.existsSync(output)) {
      const detail = firstLine(commandText(result)) || 'driver wrote no result';
      stages.push(stage('pages', [check('app driver', 'FAIL', detail)]));
      stages.push(stage('compose', [check('app driver', 'FAIL', detail)]));
    } else {
      const data = JSON.parse(fs.readFileSync(output, 'utf8'));
      stages.push(stage('pages', data.pages.checks.map((c) => check(c.name, c.status, c.detail, c.evidence || [])), 'Fresh watch-only profile. Warnings are recorded and do not fail the stage.'));
      stages.push(stage('compose', [
        ...data.compose.checks.map((c) => check(c.name, c.status, c.detail, c.evidence || [])),
        check('started pid stopped', data.process?.stopped ? 'PASS' : 'FAIL', `pid ${data.process?.pid || 'unknown'}`),
      ], 'Uses the real forms and live API only through unsigned composition. Signing and broadcast endpoints are blocked.'));
    }
  } catch (error) {
    stages.push(stage('pages', [check('stage execution', 'FAIL', error.stack || error.message)]));
    stages.push(stage('compose', [check('stage execution', 'FAIL', error.stack || error.message)]));
  }
  write();
  console.log(`pages: ${stages.at(-2).status}`);
  console.log(`compose: ${stages.at(-1).status}`);

  await addStage('release-files', async () => {
    if (!options.assets) return stage('release-files', [check('release assets', 'SKIP', '--assets was not supplied')]);
    const checks = [];
    const selection = selectDmgs(listAssetFiles(options.assets), APP_NAME);
    for (const problem of selection.problems) checks.push(check('DMG selection', 'FAIL', problem));
    if (selection.ok) checks.push(check('DMG selection', 'PASS', selection.selected.map((d) => d.name).join(', ')));
    const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const expectedVolume = `${packageJson.name} ${packageJson.version}`;
    for (const { kind, name: dmgName } of selection.selected) {
      const dmg = path.join(options.assets, dmgName);
      const commands = [
        [`DMG code signature (${kind})`, 'codesign', ['--verify', '--deep', '--strict', dmg]],
        [`DMG notarization policy (${kind})`, 'spctl', ['-a', '-t', 'open', '--context', 'context:primary-signature', '-v', dmg]],
        [`DMG stapled ticket (${kind})`, 'xcrun', ['stapler', 'validate', dmg]],
      ];
      for (const [name, bin, args] of commands) {
        const result = await command(bin, args);
        const text = commandText(result);
        const notarized = !name.startsWith('DMG notarization policy') || /Notarized Developer ID/i.test(text);
        checks.push(check(name, result.ok && notarized ? 'PASS' : 'FAIL', firstLine(text) || 'verified'));
      }
      const mount = path.join(runDir, `dmg-mount-${kind}`);
      fs.mkdirSync(mount);
      const attached = await command('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, dmg], { timeout: 180_000 });
      if (!attached.ok) checks.push(check(`DMG mount (${kind})`, 'FAIL', firstLine(commandText(attached))));
      else {
        try {
          checks.push(check(`DMG background (${kind})`, fs.existsSync(path.join(mount, '.background/mac-installer-bg.png')) ? 'PASS' : 'FAIL', '.background/mac-installer-bg.png'));
          const info = await command('diskutil', ['info', mount]);
          const volume = (commandText(info).match(/^\s*Volume Name:\s*(.+)$/m) || [])[1]?.trim();
          checks.push(check(`DMG volume name (${kind})`, volume === expectedVolume ? 'PASS' : 'FAIL', `${volume || 'unknown'}; expected ${expectedVolume}`));
          const innerApp = fs.readdirSync(mount).find((entry) => entry.endsWith('.app'));
          const exec = innerApp ? await command('plutil', ['-extract', 'CFBundleExecutable', 'raw', path.join(mount, innerApp, 'Contents/Info.plist')]) : null;
          if (!exec?.ok) checks.push(check(`DMG architectures (${kind})`, 'FAIL', innerApp ? firstLine(commandText(exec)) : 'no .app in the DMG'));
          else {
            const lipo = await command('lipo', ['-archs', path.join(mount, innerApp, 'Contents/MacOS', exec.stdout.trim())]);
            const arch = lipo.ok ? checkDmgArchs(kind, lipo.stdout) : { ok: false, got: firstLine(commandText(lipo)), expected: '' };
            checks.push(check(`DMG architectures (${kind})`, arch.ok ? 'PASS' : 'FAIL', `${arch.got}; expected ${arch.expected}`));
          }
        } finally {
          const detached = await command('hdiutil', ['detach', mount], { timeout: 120_000 });
          checks.push(check(`DMG detached (${kind})`, detached.ok ? 'PASS' : 'FAIL', firstLine(commandText(detached)) || mount));
        }
      }
    }
    const checksumFile = path.join(options.assets, 'checksums.txt');
    if (!fs.existsSync(checksumFile)) checks.push(check('checksums.txt', 'FAIL', 'file is missing'));
    else {
      const verified = await verifyChecksums(options.assets, fs.readFileSync(checksumFile, 'utf8'), listAssetFiles(options.assets));
      checks.push(check('asset checksums', verified.ok ? 'PASS' : 'FAIL', `${verified.checked} file(s) checked`, verified.problems));
    }
    const plist = path.join(options.app, 'Contents/Info.plist');
    const plistVersionResult = await command('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', plist]);
    const sources = { packageJson: packageJson.version, infoPlist: plistVersionResult.ok ? plistVersionResult.stdout.trim() : null };
    const iss = path.join(ROOT, 'misc/FreeWallet.iss');
    if (fs.existsSync(iss)) sources.windowsIssDefault = extractIssDefaultVersion(fs.readFileSync(iss, 'utf8'));
    for (const name of ['CHANGELOG.md', 'RELEASE-NOTES.md']) {
      const file = path.join(ROOT, name);
      if (fs.existsSync(file)) sources[name] = extractDocumentVersion(fs.readFileSync(file, 'utf8'));
    }
    const versions = compareVersions(packageJson.version, sources);
    checks.push(check('release version agreement', versions.ok ? 'PASS' : 'FAIL', JSON.stringify(sources), versions.problems));
    return stage('release-files', checks);
  });

  await addStage('libraries', async () => {
    const checks = [];
    const npmCli = process.env.npm_execpath;
    const auditResult = npmCli
      ? await command(process.execPath, [npmCli, 'audit', '--omit=dev', '--json'], { timeout: 300_000 })
      : await command('npm', ['audit', '--omit=dev', '--json'], { timeout: 300_000 });
    let audit;
    try { audit = JSON.parse(auditResult.stdout); }
    catch { checks.push(check('npm production audit', 'FAIL', firstLine(commandText(auditResult)))); }
    if (audit) {
      const assessed = assessAudit(audit);
      checks.push(check('npm production audit', assessed.ok ? 'PASS' : 'FAIL', JSON.stringify(assessed.counts), assessed.blocking.map((v) => `${v.name}: ${v.severity}, fix ${JSON.stringify(v.fixAvailable)}`)));
    }
    try {
      const response = await fetch('https://nwjs.io/versions.json', { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const latest = latestNwVersion(await response.json());
      const configured = extractNwVersion(fs.readFileSync(path.join(ROOT, 'release/build.mjs'), 'utf8'));
      checks.push(check('NW.js current version', latest && configured && compareSemver(configured, latest) >= 0 ? 'PASS' : 'FAIL', `configured ${configured || 'unknown'}, latest ${latest || 'unknown'}`));
    } catch (error) { checks.push(check('NW.js current version', 'FAIL', error.message)); }
    const gh = await command('gh', ['api', 'repos/jdogresorg/freewallet-desktop/dependabot/alerts?state=open', '--paginate', '--slurp'], { timeout: 120_000 });
    if (!gh.ok) checks.push(check('open Dependabot alerts', 'SKIP', firstLine(commandText(gh)) || 'gh lacks access'));
    else {
      try {
        const parsed = JSON.parse(gh.stdout);
        const alerts = Array.isArray(parsed[0]) ? parsed.flat() : parsed;
        checks.push(check('open Dependabot alerts', alerts.length ? 'FAIL' : 'PASS', `${alerts.length} open alert(s)`, alerts.slice(0, 20).map((a) => `${a.dependency?.package?.name}: ${a.security_advisory?.severity}`)));
      } catch { checks.push(check('open Dependabot alerts', 'FAIL', 'gh returned invalid JSON')); }
    }
    return stage('libraries', checks);
  });

  await addStage('testnet', async () => {
    if (!options.full) return stage('testnet', [check('testnet transaction set', 'SKIP', 'quick mode; use --full')]);
    const output = path.join(runDir, 'testnet-check.json');
    const args = [
      '--app', options.app, '--config', options.config, '--output', output,
      '--work-dir', path.join(runDir, 'testnet-work'), '--testnet',
      '--testnet-secret', options.testnetSecret, '--testnet-password', options.testnetPassword,
      '--confirm-timeout-minutes', String(options.confirmTimeoutMinutes),
    ];
    const result = await nodeScript(path.join(ROOT, 'release-check/app-check.mjs'), args, { timeout: (options.confirmTimeoutMinutes + 40) * 60_000 });
    if (result.signal) stopRecordedApp(path.join(runDir, 'testnet-work', 'app.pid'));
    fs.writeFileSync(path.join(runDir, 'testnet-check.log'), commandText(result) + '\n');
    if (!fs.existsSync(output)) return stage('testnet', [check('testnet driver', 'FAIL', firstLine(commandText(result)))]);
    const data = JSON.parse(fs.readFileSync(output, 'utf8'));
    return stage('testnet', [
      ...data.testnet.checks.map((c) => check(c.name, c.status, c.detail, c.evidence || [])),
      check('started pid stopped', data.process?.stopped ? 'PASS' : 'FAIL', `pid ${data.process?.pid || 'unknown'}`),
    ], 'Real testnet4 signing and broadcast through the forms; sources, token and fee rate come from config.testnet.');
  });

  meta.finishedAt = new Date().toISOString();
  write();
  const failed = stages.some((item) => item.status === 'FAIL');
  console.log(`report: ${reportFile}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
