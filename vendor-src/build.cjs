// Build js/bitcoinjs6.min.js from this pinned source tree, reproducibly.
// Usage: npm ci && node build.cjs            (writes ../js/bitcoinjs6.min.js)
//        npm ci && node build.cjs --verify   (rebuilds in memory, exits 1 unless it equals the committed file)
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const browserify = require('browserify');
const { minify } = require('terser');

const HERE = __dirname;
const OUT = path.join(HERE, '..', 'js', 'bitcoinjs6.min.js');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

function bundle() {
  return new Promise((resolve, reject) => {
    // Relative entry and basedir keep machine paths out of the output.
    const b = browserify('./index.js', { basedir: HERE, detectGlobals: true, insertGlobals: false, debug: false });
    b.bundle((err, buf) => (err ? reject(err) : resolve(buf.toString('utf8'))));
  });
}

async function build() {
  const pkg = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8'));
  const lock = fs.readFileSync(path.join(HERE, 'package-lock.json'));
  const installed = (name) => JSON.parse(fs.readFileSync(path.join(HERE, 'node_modules', name, 'package.json'), 'utf8')).version;
  for (const [name, want] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    const have = installed(name);
    if (have !== want) throw new Error(`${name} is ${have}, package.json pins ${want}; run npm ci`);
  }
  const code = await bundle();
  if (/\/Users\/|\/home\/|[A-Z]:\\\\/.test(code)) throw new Error('bundle contains a machine path');
  const min = await minify(code, { compress: true, mangle: { reserved: ['bitcoinjs6'] }, format: { comments: false } });
  const header = '/* bitcoinjs6.min.js: bitcoinjs-lib ' + pkg.dependencies['bitcoinjs-lib']
    + ', ecpair ' + pkg.dependencies.ecpair + ', @bitcoinerlab/secp256k1 ' + pkg.dependencies['@bitcoinerlab/secp256k1']
    + '. Built by vendor-src/build.cjs (browserify ' + pkg.devDependencies.browserify + ', terser ' + pkg.devDependencies.terser
    + ') from vendor-src/package-lock.json sha256 ' + sha256(lock) + '. Global: bitcoinjs6. */\n';
  return header + min.code + '\n';
}

build().then((out) => {
  if (process.argv.includes('--verify')) {
    const committed = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    const same = committed === out;
    console.log(`${same ? 'MATCH' : 'MISMATCH'} js/bitcoinjs6.min.js rebuilt sha256 ${sha256(out)} committed sha256 ${sha256(committed)}`);
    process.exit(same ? 0 : 1);
  }
  fs.writeFileSync(OUT, out);
  console.log(`wrote js/bitcoinjs6.min.js (${out.length} bytes, sha256 ${sha256(out)})`);
  console.log('next: node build.cjs --verify');
}).catch((e) => { console.error(e.stack || e); process.exit(1); });
