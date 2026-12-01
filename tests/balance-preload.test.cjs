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

test('balance preload is sequential, unique, and limited to the active network', () => {
    const calls = [];
    const callbacks = [];
    const sandbox = {
        FW: {
            WALLET_NETWORK: 1,
            WALLET_ADDRESSES: [
                { address: 'current', network: 1 },
                { address: 'second', network: 1 },
                { address: 'second', network: 1 },
                { address: 'testnet', network: 2 }
            ]
        },
        updateWalletBalances(address, force, callback) {
            calls.push([address, force]);
            callbacks.push(callback);
        }
    };
    const preloadWalletBalances = loadFunction('preloadWalletBalances', sandbox);

    preloadWalletBalances('current');
    assert.deepEqual(calls, [['current', false]]);

    callbacks.shift()();
    assert.deepEqual(calls, [['current', false], ['second', false]]);

    callbacks.shift()();
    assert.equal(callbacks.length, 0);
});

test('wallet checks start one preload per network', () => {
    let preloads = 0;
    let refreshes = 0;
    const sandbox = {
        FW: {
            WALLET_NETWORK: 1,
            BALANCE_PRELOAD_STARTED: {}
        },
        updateNetworkInfo() {},
        checkBtcpayTransactions() {},
        getWalletAddress() { return 'current'; },
        preloadWalletBalances() { preloads++; },
        updateWalletBalances() { refreshes++; },
        updateWalletHistory() {},
        updateDispensersLists() {},
        checkAutoLock() {}
    };
    const checkUpdateWallet = loadFunction('checkUpdateWallet', sandbox);

    checkUpdateWallet(true);
    checkUpdateWallet(false);

    assert.equal(preloads, 1);
    assert.equal(refreshes, 1);
    assert.equal(sandbox.FW.BALANCE_PRELOAD_STARTED[1], true);
});

test('a cached balance still advances the preload queue', () => {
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
