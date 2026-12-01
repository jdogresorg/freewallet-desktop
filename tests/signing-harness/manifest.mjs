// Write baseline-manifest.json: the BEFORE builds' runtime, installed node_modules and vendored signing libs,
// plus the same view of the AFTER builds for diffing.  Usage: node manifest.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const plist = (app, k) => { try { return execFileSync('plutil', ['-extract', k, 'raw', path.join(app, 'Contents/Info.plist')]).toString().trim(); } catch { return null; } };

const BUILDS = {
  freewallet: {
    before: { dmg: '/Users/jdog/Sites/freewallet-desktop/releases/2.0.4/FreeWallet.osx64.dmg', app: path.join(HERE, 'apps/before/FreeWallet.app') },
    after: { app: '/Users/jdog/Sites/freewallet-desktop/tmp/release/2.1.0-b1/FreeWallet/osx-arm64/FreeWallet.app', appX64: '/Users/jdog/Sites/freewallet-desktop/tmp/release/2.1.0-b1/FreeWallet/osx-x64/FreeWallet.app' },
  },
  dogewallet: {
    before: { dmg: '/Users/jdog/Sites/dogewallet-desktop/releases/0.9.34/DogeWallet.osx64.dmg', app: path.join(HERE, 'apps/before/DogeWallet.app') },
    after: { app: '/Users/jdog/Sites/dogewallet-desktop/tmp/release/0.10.0-b1/DogeWallet/osx-arm64/DogeWallet.app', appX64: '/Users/jdog/Sites/dogewallet-desktop/tmp/release/0.10.0-b1/DogeWallet/osx-x64/DogeWallet.app' },
  },
};

function installed(appnw) {
  const nm = path.join(appnw, 'node_modules'); const out = {};
  if (!fs.existsSync(nm)) return out;
  for (const d of fs.readdirSync(nm).sort()) {
    if (d.startsWith('.')) continue;
    const dirs = d.startsWith('@') ? fs.readdirSync(path.join(nm, d)).map(x => `${d}/${x}`) : [d];
    for (const x of dirs) { try { out[x] = JSON.parse(fs.readFileSync(path.join(nm, x, 'package.json'), 'utf8')).version; } catch {} }
  }
  return out;
}
function describe(app, resultLabel, wallet) {
  if (!fs.existsSync(app)) return { app, missing: true };
  const appnw = path.join(app, 'Contents/Resources/app.nw');
  const pkg = JSON.parse(fs.readFileSync(path.join(appnw, 'package.json'), 'utf8'));
  const js = {};
  const walk = (dir, rel = '') => { for (const f of fs.readdirSync(dir).sort()) { const p = path.join(dir, f); if (fs.statSync(p).isDirectory()) walk(p, rel + f + '/'); else if (f.endsWith('.js')) js[rel + f] = sha(p); } };
  walk(path.join(appnw, 'js'));
  const fw = path.join(app, 'Contents/Frameworks/nwjs Framework.framework/Versions');
  let runtime = null;
  try { runtime = JSON.parse(fs.readFileSync(path.join(HERE, 'results', `${wallet}-${resultLabel}.json`), 'utf8')).meta.runtime; } catch {}
  return {
    app, bundleVersion: plist(app, 'CFBundleVersion'), shortVersion: plist(app, 'CFBundleShortVersionString'),
    binary: execFileSync('file', ['-b', path.join(app, 'Contents/MacOS', plist(app, 'CFBundleExecutable') || 'nwjs')]).toString().trim(),
    chromiumFramework: fs.existsSync(fw) ? fs.readdirSync(fw).filter(x => x !== 'Current') : [],
    runtimeReportedInPage: runtime ? { nw: runtime.nw, nwFlavor: runtime.nwFlavor, node: runtime.node, chromium: runtime.chromium, v8: runtime.v8, arch: runtime.arch, libs: runtime.libs, origin: runtime.origin } : null,
    packageJson: { version: pkg.version, dependencies: pkg.dependencies, overrides: pkg.overrides || null, 'chromium-args': pkg['chromium-args'] || null },
    installedNodeModules: installed(appnw),
    vendoredJsSha256: js,
  };
}

const out = { generatedAt: new Date().toISOString(), note: 'Vendored signing libraries live in app.nw/js (not node_modules); compare vendoredJsSha256 for those.', wallets: {} };
for (const [w, b] of Object.entries(BUILDS)) {
  const sums = fs.readFileSync(path.join(path.dirname(b.before.dmg), 'checksums.txt'), 'utf8');
  const expected = (sums.split('\n').find(l => l.trim().endsWith(path.basename(b.before.dmg))) || '').split(/\s+/)[0];
  const actual = sha(b.before.dmg);
  const before = { dmg: b.before.dmg, dmgSha256: actual, checksumsTxt: expected, checksumMatch: expected === actual, ...describe(b.before.app, 'before', w) };
  const after = describe(b.after.app, 'after', w);
  const afterX64 = describe(b.after.appX64, 'after-x64', w);
  const libDiff = {};
  for (const k of new Set([...Object.keys(before.installedNodeModules), ...Object.keys(after.installedNodeModules || {})])) {
    if (before.installedNodeModules[k] !== after.installedNodeModules?.[k]) libDiff[k] = `${before.installedNodeModules[k] || '-'} -> ${after.installedNodeModules?.[k] || '-'}`;
  }
  const jsDiff = Object.keys({ ...before.vendoredJsSha256, ...(after.vendoredJsSha256 || {}) }).filter(k => before.vendoredJsSha256[k] !== after.vendoredJsSha256?.[k]);
  out.wallets[w] = { before, after, afterX64, diff: { installedNodeModules: libDiff, vendoredJsChanged: jsDiff } };
}
fs.writeFileSync(path.join(HERE, 'baseline-manifest.json'), JSON.stringify(out, null, 2) + '\n');
for (const [w, x] of Object.entries(out.wallets)) {
  console.log(`${w}: dmg checksum ${x.before.checksumMatch ? 'ok' : 'MISMATCH'}; before runtime ${JSON.stringify(x.before.runtimeReportedInPage && [x.before.runtimeReportedInPage.nw, x.before.runtimeReportedInPage.nwFlavor, x.before.runtimeReportedInPage.chromium])}; vendored js changed: ${x.diff.vendoredJsChanged.join(', ') || 'none'}`);
  console.log(`  node_modules changed: ${Object.entries(x.diff.installedNodeModules).map(([k, v]) => `${k} ${v}`).join('; ') || 'none'}`);
}
console.log('wrote baseline-manifest.json');
