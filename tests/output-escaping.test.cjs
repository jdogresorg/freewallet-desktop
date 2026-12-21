const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function functionSource(file, name) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const start = source.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} must exist in ${file}`);
    const openingBrace = source.indexOf('{', start);
    let depth = 0;
    let end = openingBrace;
    for(; end < source.length; end++) {
        if(source[end] === '{') depth++;
        if(source[end] === '}') depth--;
        if(depth === 0) break;
    }
    return source.slice(start, end + 1);
}

function loadFunction(file, name, sandbox = {}) {
    vm.runInNewContext(functionSource(file, name), sandbox);
    return sandbox[name];
}

test('isValidURL accepts http and https only', () => {
    const isValidURL = loadFunction('js/util.generic.js', 'isValidURL', { URL });

    assert.equal(isValidURL('https://example.com/path?q=1'), true);
    assert.equal(isValidURL('http://1.2.3.4:8332'), true);
    assert.equal(isValidURL('ftp://example.com'), false);
    assert.equal(isValidURL('javascript:alert(1)'), false);
    assert.equal(isValidURL('not a url'), false);
});

test('isValidURL returns within two seconds on a long host-like string that does not match', () => {
    const sandbox = { URL, input: 'a'.repeat(46) + '!' };

    // The vm timeout stops a regular expression that backtracks without end
    vm.runInNewContext(functionSource('js/util.generic.js', 'isValidURL') + '; result = isValidURL(input);', sandbox, { timeout: 2000 });
    assert.equal(sandbox.result, false);
});

test('history views never write API fields into the page as markup', () => {
    const directory = path.join(root, 'html', 'history');
    const offenders = [];
    for(const name of fs.readdirSync(directory)) {
        if(!name.endsWith('.html')) continue;
        const lines = fs.readFileSync(path.join(directory, name), 'utf8').split('\n');
        lines.forEach((line, index) => {
            // A bare API field passed to .html(), or concatenated without escaping
            const bare   = /\.html\(\s*o\.[\w.\[\]]+\s*\)/.test(line),
                  concat = /\+\s*o\.(?!vin|vout|inputs|status)[a-z_]+\s*[+)]/.test(line) && /\.html\(/.test(line) &&
                           !/numeral\(|moment/.test(line),
                  unquoted = /data-livestamp='\s*\+/.test(line);
            if(bare || concat || unquoted)
                offenders.push(`${name}:${index + 1}`);
        });
    }
    assert.deepEqual(offenders, []);
});

test('asset metadata is escaped before it is added to the asset information tables', () => {
    const body = functionSource('js/freewallet-desktop.js', 'showExtendedInfo');
    const raw = body.split('\n').filter((line) =>
        /\+\s*(item\.(type|data|host|value|size)|url|arr\[[01]\])\s*\+/.test(line)
    );
    assert.deepEqual(raw, []);
});

test('address labels and the search filter are escaped in the address list', () => {
    const body = functionSource('js/freewallet-desktop.js', 'updateAddressList');

    assert.match(body, /label\s*=\s*escapeHtmlAttribute\(item\.label\)/);
    assert.match(body, /address\s*=\s*escapeHtmlAttribute\(item\.address\)/);
    assert.doesNotMatch(body, /highlight-search-term">'\s*\+\s*filter\s*\+/);
});

test('media urls from asset metadata are escaped before they reach a src attribute', () => {
    const body = functionSource('js/freewallet-desktop.js', 'showAssetArtwork');

    assert.doesNotMatch(body, /src="[^"]*'\s*\+\s*(video|audio)\s*\+/);
});
