const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function loadFunction(file, name, sandbox = {}) {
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
    vm.runInNewContext(source.slice(start, end + 1), sandbox);
    return sandbox[name];
}

test('HTML attribute escaping neutralizes markup and quoted attributes', () => {
    const escapeHtmlAttribute = loadFunction('js/util.generic.js', 'escapeHtmlAttribute');

    assert.equal(
        escapeHtmlAttribute('<img name="implementation" onerror=\'alert(1)\'>&'),
        '&lt;img name=&quot;implementation&quot; onerror=&#39;alert(1)&#39;&gt;&amp;'
    );
    assert.equal(escapeHtmlAttribute(null), 'null');
});

test('Bootstrap tooltips never enable HTML rendering', () => {
    const files = ['index.html', 'js/freewallet-desktop.js'];
    const pending = [path.join(root, 'html')];
    while(pending.length) {
        const directory = pending.pop();
        for(const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const file = path.join(directory, entry.name);
            if(entry.isDirectory()) pending.push(file);
            if(entry.isFile() && entry.name.endsWith('.html')) files.push(path.relative(root, file));
        }
    }
    for(const file of files) {
        const source = fs.readFileSync(path.join(root, file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
        assert.doesNotMatch(source, /html\s*:\s*true/, file);
    }
});

test('network cache refresh rejects malformed and future timestamps', () => {
    const shouldRefresh = loadFunction('js/freewallet-desktop.js', 'shouldRefreshNetworkInfo');
    const now = 2_000_000;

    assert.equal(shouldRefresh('not-a-number', now), true);
    assert.equal(shouldRefresh('-1', now), true);
    assert.equal(shouldRefresh(String(now + 1), now), true);
    assert.equal(shouldRefresh(String(now - 299_999), now), false);
    assert.equal(shouldRefresh(String(now - 300_000), now), true);
});

test('URI actions serialize dialogs and retain only the newest pending event', () => {
    const handled = [];
    const sandbox = {
        FW: { URI_DIALOG_ACTIVE: false, URI_PENDING: null },
        processURIData(data) { handled.push(data); },
        setTimeout(callback) { callback(); }
    };
    const begin = loadFunction('js/freewallet-desktop.js', 'beginURIAction', sandbox);
    const finish = loadFunction('js/freewallet-desktop.js', 'finishURIAction', sandbox);

    assert.equal(begin('first'), true);
    assert.equal(begin('second'), false);
    assert.equal(begin('third'), false);
    assert.equal(sandbox.FW.URI_PENDING, 'third');

    finish();
    assert.deepEqual(handled, ['third']);
    assert.equal(sandbox.FW.URI_PENDING, null);
    assert.equal(begin('fourth'), true);
});

test('decoder completes with an error when the proxy response is invalid', () => {
    const sandbox = {
        console: { log() {} },
        clearTimeout,
        setTimeout,
        $: {
            ajax(options) {
                assert.equal(options.timeout, 15000);
                options.complete({ responseJSON: {} }, 'success');
            }
        },
        decodeXCPTransaction() {
            assert.fail('XCP decoding must not run without a decoded Bitcoin transaction');
        },
        decodeBTNSTransaction() {}
    };
    vm.runInNewContext(
        fs.readFileSync(path.join(root, 'js/BTNS-Decoder/transaction.js'), 'utf8'),
        sandbox
    );

    let result;
    sandbox.decodeTransaction('mainnet', '00', (tx, error) => {
        result = { tx, error };
    });

    assert.equal(result.tx, null);
    assert.match(result.error, /decode/i);
});

test('source lookup completes with an error when a previous transaction is unavailable', () => {
    const sandbox = {
        console: { log() {} },
        clearTimeout,
        setTimeout,
        $: { ajax() {} }
    };
    vm.runInNewContext(
        fs.readFileSync(path.join(root, 'js/BTNS-Decoder/transaction.js'), 'utf8'),
        sandbox
    );
    sandbox.getRawTransaction = function(network, txid, callback) {
        callback(null, 'Previous transaction lookup failed.');
    };

    let result;
    sandbox.getSourceAddress('mainnet', { txid: 'abc', vout: 0 }, (address, error) => {
        result = { address, error };
    });

    assert.equal(result.address, false);
    assert.match(result.error, /previous transaction/i);
});
