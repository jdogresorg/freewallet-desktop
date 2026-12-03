// Compare two harness results and exit non-zero on any difference.
// Usage: node compare.mjs <wallet> [labelA=before] [labelB=after]
//        node compare.mjs --files <a.json> <b.json>
import fs from 'node:fs';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const a = process.argv.slice(2);
let fa, fb;
if (a[0] === '--files') { fa = path.resolve(a[1]); fb = path.resolve(a[2]); }
else {
  if (!a[0]) { console.error('usage: node compare.mjs <wallet> [labelA=before] [labelB=after] | --files <a.json> <b.json>'); process.exit(2); }
  fa = path.join(HERE, 'results', `${a[0]}-${a[1] || 'before'}.json`);
  fb = path.join(HERE, 'results', `${a[0]}-${a[2] || 'after'}.json`);
}
const A = JSON.parse(fs.readFileSync(fa, 'utf8')), Bv = JSON.parse(fs.readFileSync(fb, 'utf8'));
const diffs = [];
const lines = [];
const firstLine = (c) => String((c.console && c.console[0]) || c.error || '').split('\n')[0].replace(/chrome-extension:\/\/[a-z]+/g, 'ext').slice(0, 200);

lines.push(`A: ${path.relative(HERE, fa)}  (${A.summary?.runtime})`);
lines.push(`B: ${path.relative(HERE, fb)}  (${Bv.summary?.runtime})`);
if (A.meta?.fixturesSha256 !== Bv.meta?.fixturesSha256) diffs.push('fixtures differ between runs (results are not comparable)');
if (A.meta?.fatal || Bv.meta?.fatal) diffs.push(`fatal: A=${A.meta?.fatal} B=${Bv.meta?.fatal}`);

const ids = [...new Set([...Object.keys(A.cases || {}), ...Object.keys(Bv.cases || {})])];
for (const id of ids) {
  const x = A.cases?.[id], y = Bv.cases?.[id];
  let verdict;
  if (!x || !y) verdict = `DIFF missing in ${!x ? 'A' : 'B'}`;
  else if (x.status !== y.status) verdict = `DIFF status ${x.status} -> ${y.status}${y.error ? ' (' + firstLine(y) + ')' : ''}`;
  else if (x.status !== 'ok') verdict = firstLine(x) === firstLine(y) ? `SAME (both ${x.status}: ${firstLine(x)})` : `DIFF error text: "${firstLine(x)}" -> "${firstLine(y)}"`;
  else if (x.deterministic !== y.deterministic) verdict = `DIFF determinism ${x.deterministic} -> ${y.deterministic}`;
  else if (x.deterministic) verdict = x.sha256 === y.sha256 ? `SAME bytes ${x.sha256.slice(0, 16)}` : `DIFF bytes ${x.sha256.slice(0, 16)} -> ${y.sha256.slice(0, 16)}`;
  else if (x.fn === 'signMessage') verdict = (x.verify?.ok && y.verify?.ok && x.verify2 && y.verify2 && (x.verify.header >= 31) === (y.verify.header >= 31)) ? 'SAME (randomized signature; both verify against the pubkey, same compressed-key flag)' : `DIFF message signature validity/header A=${JSON.stringify(x.verify)} B=${JSON.stringify(y.verify)}`;
  else verdict = (x.verify?.ok && y.verify?.ok && x.skeleton === y.skeleton) ? 'SAME (randomized signature; skeleton equal, both verify)' : 'DIFF skeleton or validity';
  if (x?.status === 'ok' && x.verify && x.verify.ok === false) verdict += ' [A does not verify]';
  if (y?.status === 'ok' && y.verify && y.verify.ok === false) verdict = 'DIFF ' + verdict + ' [B does not verify]';
  if (verdict.startsWith('DIFF')) diffs.push(`${id}: ${verdict}`);
  lines.push(`${verdict.startsWith('DIFF') ? 'DIFF' : 'same'}  ${id}  ${verdict}`);
}

const ad = (r) => JSON.stringify({ c: r.addresses?.checks, h: r.addresses?.hdP2pkhMainnet, b: r.addresses?.bookSha256 });
if (ad(A) !== ad(Bv)) diffs.push('addresses differ'); else lines.push(`same  addresses (book sha ${A.addresses?.bookSha256?.slice(0, 16)}, ${A.addresses?.bookSize} entries)`);

for (const [tag, r] of [['A', A], ['B', Bv]]) {
  if (!r.profile) { lines.push(`note  ${tag} ran no old-profile check`); continue; }
  const p = r.profile;
  lines.push(`${p.ok ? 'same' : 'FAIL'}  ${tag} old profile ${p.source}: unlocked=${p.unlock?.unlocked} wrongPasswordRejected=${p.unlock?.wrongPasswordRejected} originMatches=${p.originMatchesProfile} addressesOk=${p.addresses?.checks?.ok} signingSameAsFresh=${p.signingSameAsFresh}`);
  if (!p.ok) diffs.push(`${tag} old-profile check failed`);
}
if (A.profile && Bv.profile) {
  for (const id of Object.keys(A.profile.cases || {})) {
    const x = A.profile.cases[id], y = Bv.profile.cases?.[id];
    if (x.deterministic && y?.deterministic && x.sha256 !== y.sha256) diffs.push(`profile ${id}: bytes differ`);
  }
}

console.log(lines.join('\n'));
console.log(diffs.length ? `\n${diffs.length} difference(s):\n- ` + diffs.join('\n- ') : '\nNo differences: every case is byte-identical (or, for randomized paths, structurally identical and valid).');
process.exit(diffs.length ? 1 : 0);
