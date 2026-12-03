const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'freewallet-desktop.js'), 'utf8');

function loadFunction(name, sandbox) {
    const start = source.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} must exist`);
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

test('wallet checks refresh only the active address, as 2.0.4 did', () => {
    const refreshed = [];
    const sandbox = {
        FW: { WALLET_NETWORK: 1, WALLET_ADDRESSES: [{ address: 'current', network: 1 }, { address: 'second', network: 1 }] },
        updateNetworkInfo() {},
        checkBtcpayTransactions() {},
        getWalletAddress() { return 'current'; },
        updateWalletBalances(address) { refreshed.push(address); },
        updateWalletHistory() {},
        updateDispensersLists() {},
        checkAutoLock() {}
    };
    const checkUpdateWallet = loadFunction('checkUpdateWallet', sandbox);

    checkUpdateWallet(true);
    checkUpdateWallet(false);

    assert.deepEqual(refreshed, ['current', 'current']);
    assert.equal(source.includes('function preloadWalletBalances('), false);
});

test('a cached balance returns without a new request', () => {
    let result;
    const cached = { address: 'cached', lastUpdated: Date.now(), data: [] };
    const sandbox = {
        FW: { WALLET_ADDRESS: 'cached' },
        Date,
        getAddressBalance() { return cached; }
    };
    const updateWalletBalances = loadFunction('updateWalletBalances', sandbox);

    updateWalletBalances('cached', false, info => { result = info; });
    assert.equal(result, cached);
});

test('overlapping explorer requests keep separate balance records', () => {
    const requests = [];
    const sandbox = {
        FW: { EXPLORER_API: 'https://example.invalid' },
        $: {
            getJSON(url, success) {
                const request = {
                    url,
                    success,
                    fail(callback) { this.failure = callback; }
                };
                requests.push(request);
                return request;
            }
        }
    };
    const updateBalances = loadFunction('updateBalances', sandbox);
    const first = { address: 'first', data: [] };
    const second = { address: 'second', data: [] };

    updateBalances('first', 1, true, () => {}, first);
    updateBalances('second', 1, true, () => {}, second);
    requests[1].success({ data: [{ asset: 'SECOND' }], total: 1 });
    requests[0].success({ data: [{ asset: 'FIRST' }], total: 1 });

    assert.deepEqual(first.data, [{ asset: 'FIRST' }]);
    assert.deepEqual(second.data, [{ asset: 'SECOND' }]);
});
