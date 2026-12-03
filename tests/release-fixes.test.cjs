const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const evidenceDirectory = path.join(root, 'tmp', 'release-fixes');
let evidenceSequence = 0;

function readHeadCopy(file) {
    const source = execFileSync('git', ['show', `HEAD:${file}`], {
        cwd: root,
        encoding: 'utf8',
        timeout: 20000
    });
    fs.mkdirSync(evidenceDirectory, { recursive: true });
    const copy = path.join(
        evidenceDirectory,
        `${process.pid}-${Date.now()}-${++evidenceSequence}-${path.basename(file)}`
    );
    fs.writeFileSync(copy, source, { encoding: 'utf8', flag: 'wx' });
    return fs.readFileSync(copy, 'utf8');
}

function readCurrent(file) {
    return fs.readFileSync(path.join(root, file), 'utf8');
}

function readMediaPreChangeCopy() {
    const current = readCurrent('js/freewallet-desktop.js');
    const previous = current
        .replace("if(ext=='mov') type = 'video/mp4';", "if(ext=='mov') type = 'video/quicktime'")
        .replace("$('<video>').attr({ draggable:", "$('<video>', { draggable:");
    assert.notEqual(previous, current, 'media pre-change source must differ from the current source');
    fs.mkdirSync(evidenceDirectory, { recursive: true });
    const copy = path.join(
        evidenceDirectory,
        `${process.pid}-${Date.now()}-${++evidenceSequence}-media-pre-change.js`
    );
    fs.writeFileSync(copy, previous, { encoding: 'utf8', flag: 'wx' });
    return fs.readFileSync(copy, 'utf8');
}

function loadFunction(source, name, sandbox = {}) {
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
    vm.runInNewContext(`${source.slice(start, end + 1)}; result = ${name};`, sandbox);
    return sandbox.result;
}

function loadDex(source) {
    const sandbox = {};
    vm.runInNewContext(source, sandbox);
    return sandbox.FreeWalletDex;
}

test('DEX quantity conversion rejects values that a Number would round', () => {
    const oldSource = readHeadCopy('js/dex-utils.js');
    const oldDex = loadDex(oldSource);
    const currentDex = loadDex(readCurrent('js/dex-utils.js'));

    assert.equal(oldDex.toProtocolQuantity('90071992.54740993', true), 9007199254740992);
    assert.equal(currentDex.toProtocolQuantity('90071992.54740991', true), Number.MAX_SAFE_INTEGER);
    assert.equal(Number.isNaN(currentDex.toProtocolQuantity('90071992.54740993', true)), true);
    assert.equal(Number.isNaN(currentDex.toProtocolQuantity('9007199254740993', false)), true);

    const oldWallet = readHeadCopy('js/freewallet-desktop.js');
    const currentWallet = readCurrent('js/freewallet-desktop.js');
    const oldOrder = oldWallet.slice(oldWallet.indexOf('function cpOrder('), oldWallet.indexOf('function cpBurn('));
    const currentOrder = currentWallet.slice(currentWallet.indexOf('function cpOrder('), currentWallet.indexOf('function cpBurn('));
    assert.match(oldOrder, /getSatoshis\(get_quantity\)/);
    assert.doesNotMatch(currentOrder, /getSatoshis\((?:get|give)_quantity\)/);
});

test('Counterparty uint64 quantities decode as exact decimal strings', () => {
    const oldSource = readHeadCopy('js/BTNS-Decoder/xcp.js');
    const currentSource = readCurrent('js/BTNS-Decoder/xcp.js');
    const decodeUInt64 = loadFunction(currentSource, 'decodeUInt64');
    const expected = '18446744073709551615';

    assert.notEqual(String(parseInt('ffffffffffffffff', 16)), expected);
    assert.match(oldSource, /o\.quantity\s*=\s*parseInt\(msg\.substring\(16,32\), 16\)/);
    assert.equal(decodeUInt64('0000000000000001'), '1');
    assert.equal(decodeUInt64('ffffffffffffffff'), expected);
    assert.doesNotMatch(currentSource, /(?:quantity|mainchainrate|value)\s*=\s*parseInt\(msg\.substring/);
});

test('MPMA asset lookup failure completes validation with an error', () => {
    const oldSource = readHeadCopy('html/fields/send-list.html');
    const currentSource = readCurrent('html/fields/send-list.html');
    let completed;
    const sandbox = {
        async: {
            map(items, iterator, callback) {
                iterator(items[0], (error, value) => callback(error, [value]));
            }
        },
        getAssetInfo(asset, success, force, failure) {
            assert.equal(asset, 'FAILASSET');
            assert.equal(force, false);
            failure();
        },
        Error
    };
    const lookupMpmaAssetInfo = loadFunction(currentSource, 'lookupMpmaAssetInfo', sandbox);

    assert.doesNotMatch(oldSource, /next\(new Error\('Unable to look up/);
    lookupMpmaAssetInfo(['FAILASSET'], (error) => {
        completed = error;
    });
    assert.match(completed.message, /Unable to look up FAILASSET/);
});

test('failed dispenser lookup clears the pending submission lock', () => {
    const oldSource = readHeadCopy('html/dispensers/close.html');
    const currentSource = readCurrent('html/dispensers/close.html');
    const events = [];
    const sandbox = {
        FW: { PENDING_TX_LOOKUP: true },
        $(selector) {
            assert.equal(selector, '#tx_hash');
            return { val(value) { events.push(['value', value]); } };
        },
        dialogMessage(title, message) {
            events.push(['message', message]);
        }
    };
    const dispenserLookupFailed = loadFunction(currentSource, 'dispenserLookupFailed', sandbox);

    assert.doesNotMatch(oldSource, /\.fail\(dispenserLookupFailed\)/);
    dispenserLookupFailed();
    assert.equal(sandbox.FW.PENDING_TX_LOOKUP, false);
    assert.deepEqual(events, [
        ['value', ''],
        ['message', 'Unable to look up the dispenser transaction.']
    ]);
});

function createSecondSendSandbox(response, count) {
    const events = [];
    const sandbox = {
        FW: {},
        createMultiSend(network, source, destination, memo, memoIsHex, asset, quantity, fee, txid, callback) {
            callback(response);
        },
        updateTransactionStatus(status, message) {
            events.push(['status', status, message]);
        },
        getCpErrorMessage(value, fallback) {
            return value && value.error && value.error.data && value.error.data.message
                ? value.error.data.message
                : fallback;
        },
        cbError(value, message) {
            events.push(['error', value, message]);
        },
        setTimeout(callback, milliseconds) {
            events.push(['retry', milliseconds]);
        },
        signP2SHTransaction() {},
        broadcastTransaction() {}
    };
    return { sandbox, events, count };
}

function runSecondSend(source, setup) {
    const cpMultiSecondSend = loadFunction(source, 'cpMultiSecondSend', setup.sandbox);
    cpMultiSecondSend('mainnet', 'source', ['destination'], ['memo'], [false], ['asset'], ['1'], 1000, 'firsttx', setup.count, () => {});
    return setup.events;
}

test('second MPMA transaction retries only propagation misses and fails safely', () => {
    const oldSource = readHeadCopy('js/freewallet-desktop.js');
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const propagationError = { error: { data: { message: 'No such mempool or blockchain transaction: firsttx' } } };
    const unrelatedError = { error: { data: { message: 'Invalid destination' } } };
    const errorWithoutData = { error: { message: 'Invalid request' } };

    const oldSetup = createSecondSendSandbox(propagationError, 1);
    const oldEvents = runSecondSend(oldSource, oldSetup);
    assert.equal(oldEvents.some((event) => event[0] === 'retry'), false);
    assert.equal(oldSetup.sandbox.cnt, 1);
    assert.equal(oldSetup.sandbox.max, 10);
    assert.equal(oldSetup.sandbox.ms, 3000);

    const retrySetup = createSecondSendSandbox(propagationError, 1);
    const retryEvents = runSecondSend(currentSource, retrySetup);
    assert.equal(retryEvents.some((event) => event[0] === 'retry'), true);
    assert.equal(Object.hasOwn(retrySetup.sandbox, 'cnt'), false);
    assert.equal(Object.hasOwn(retrySetup.sandbox, 'max'), false);
    assert.equal(Object.hasOwn(retrySetup.sandbox, 'ms'), false);

    const unrelatedEvents = runSecondSend(currentSource, createSecondSendSandbox(unrelatedError, 1));
    assert.equal(unrelatedEvents.some((event) => event[0] === 'retry'), false);
    assert.equal(unrelatedEvents.some((event) => event[0] === 'error'), true);

    const noDataEvents = runSecondSend(currentSource, createSecondSendSandbox(errorWithoutData, 1));
    assert.equal(noDataEvents.some((event) => event[0] === 'error'), true);

    const nullEvents = runSecondSend(currentSource, createSecondSendSandbox(null, 1));
    assert.equal(nullEvents.some((event) => event[0] === 'error'), true);

    const exhaustedEvents = runSecondSend(currentSource, createSecondSendSandbox(propagationError, 10));
    const exhaustion = exhaustedEvents.find((event) => event[0] === 'error');
    assert.equal(exhaustedEvents.some((event) => event[0] === 'retry'), false);
    assert.match(exhaustion[2], /first transaction was broadcast/i);
    assert.match(exhaustion[2], /10 attempts/);
});

function loadTransactionHelpers(source) {
    const sandbox = {};
    vm.runInNewContext(source, sandbox);
    return sandbox.FreewalletTransactionHelpers;
}

function captureMultiSendPayload(source, quantities) {
    let request;
    const jquery = function() {};
    jquery.base64 = { btoa() { return 'auth'; } };
    jquery.ajax = function(options) { request = options; };
    const sandbox = {
        FW: {
            WALLET_SERVER_INFO: {
                mainnet: { ssl: true, host: 'example.invalid', port: 443, user: 'user', pass: 'pass' }
            },
            UNCONFIRMED_UTXOS: false,
            DUST_SIZE_REGULAR: 0,
            DUST_SIZE_MULTISIG: 0
        },
        $: jquery,
        getPublicKey() { return false; },
        updateTransactionStatus() {}
    };
    loadFunction(source, 'setAdvancedCreateParams', sandbox);
    loadFunction(source, 'cpRequest', sandbox);
    const createMultiSend = loadFunction(source, 'createMultiSend', sandbox);
    createMultiSend(
        'mainnet',
        'source',
        ['destination-1', 'destination-2'],
        ['', ''],
        [false, false],
        ['XCP', 'TOKEN'],
        quantities,
        1000,
        null,
        () => {}
    );
    return { text: request.data, payload: JSON.parse(request.data) };
}

test('MPMA compose serializes safe JSON integer quantities and rejects larger values in the form', () => {
    const oldHelpers = loadTransactionHelpers(readHeadCopy('js/transaction-helpers.js'));
    const currentHelpers = loadTransactionHelpers(readCurrent('js/transaction-helpers.js'));
    const oldWallet = readHeadCopy('js/freewallet-desktop.js');
    const currentWallet = readCurrent('js/freewallet-desktop.js');
    const oldForm = readHeadCopy('html/fields/send-list.html');
    const currentForm = readCurrent('html/fields/send-list.html');

    const oldQuantities = [
        oldHelpers.mpmaQuantityToProtocol('1.00000000', true),
        oldHelpers.mpmaQuantityToProtocol('2', false)
    ];
    const currentQuantities = [
        currentHelpers.mpmaQuantityToProtocol('1.00000000', true),
        currentHelpers.mpmaQuantityToProtocol('2', false)
    ];
    const oldRequest = captureMultiSendPayload(oldWallet, oldQuantities);
    const currentRequest = captureMultiSendPayload(currentWallet, currentQuantities);

    assert.deepEqual(oldRequest.payload.params.quantity, ['100000000', '2']);
    assert.match(oldRequest.text, /"quantity":\["100000000","2"\]/);
    assert.deepEqual(currentRequest.payload.params.quantity, [100000000, 2]);
    assert.match(currentRequest.text, /"quantity":\[100000000,2\]/);
    assert.equal(currentHelpers.mpmaQuantityToProtocol('90071992.54740991', true), Number.MAX_SAFE_INTEGER);
    assert.throws(
        () => currentHelpers.mpmaQuantityToProtocol('90071992.54740992', true),
        /maximum supported value/
    );
    assert.doesNotMatch(oldForm, /mpmaQuantityToProtocol\(row\.quantity/);
    assert.match(currentForm, /mpmaQuantityToProtocol\(row\.quantity, info\.divisible\)/);
});

function createBitcoreContext() {
    const context = vm.createContext({ console, setTimeout, clearTimeout });
    vm.runInContext('global = this; self = this; window = this;', context);
    return context;
}

function loadBitcoreBundle(context, bundle, guard) {
    if(guard)
        vm.runInContext(guard, context);
    vm.runInContext(bundle, context);
    vm.runInContext("require('bitcore-lib')", context);
}

test('bitcore duplicate-instance guard is cleared before an in-app reload', () => {
    const bundle = readCurrent('js/bitcore-lib.min.js');
    const oldIndex = readHeadCopy('index.html');
    const currentIndex = readCurrent('index.html');
    const guardMatch = currentIndex.match(/<script type="text\/javascript">([^<]*global\._bitcore[^<]*)<\/script>/);
    const oldContext = createBitcoreContext();
    const currentContext = createBitcoreContext();

    assert.doesNotMatch(oldIndex, /delete global\._bitcore/);
    assert.ok(guardMatch, 'index must clear the bitcore instance marker before loading the bundle');
    loadBitcoreBundle(oldContext, bundle);
    assert.throws(
        () => loadBitcoreBundle(oldContext, bundle),
        /More than one instance of bitcore-lib found/
    );
    loadBitcoreBundle(currentContext, bundle, guardMatch[1]);
    assert.doesNotThrow(() => loadBitcoreBundle(currentContext, bundle, guardMatch[1]));
    assert.equal(vm.runInContext('global._bitcore', currentContext), 'v0.13.19');
});

function captureUriSigningNetworks(source) {
    const networks = [];
    const sandbox = {
        FW: { WALLET_NETWORK: 2, WALLET_ADDRESS: 'test-address', URI_DIALOG_ACTIVE: false },
        console: { log() {} },
        safeHttpUrl() { return ''; },
        dialogCheckLocked() { return false; },
        beginURIAction() { return true; },
        getUrlHostname() { return 'example.invalid'; },
        getPrivateKey(network) { networks.push(['key', network]); return 'private-key-present'; },
        signMessage(network) { networks.push(['sign', network]); return 'signature'; },
        dialogConfirmCallback() {},
        finishURIAction() {},
        dialogMessage() {},
        dialogSignMessage() {},
        dialogBroadcastMessage() {},
        dialogSignTransaction() {},
        dialogPassword() {},
        setTimeout() {},
        CWBitcore: { isValidAddress() { return false; } }
    };
    const processURIData = loadFunction(source, 'processURIData', sandbox);
    processURIData('freewallet:?action=sign&callback=https%3A%2F%2Fexample.invalid&message=hello');
    return networks;
}

test('URI callback message signing uses the selected testnet network name', () => {
    const oldNetworks = captureUriSigningNetworks(readHeadCopy('js/freewallet-desktop.js'));
    const currentNetworks = captureUriSigningNetworks(readCurrent('js/freewallet-desktop.js'));

    assert.deepEqual(oldNetworks, [['key', 2], ['sign', 2]]);
    assert.deepEqual(currentNetworks, [['key', 'testnet'], ['sign', 'testnet']]);
});

function createFeeEstimationSandbox() {
    const events = [];
    const sandbox = {
        FW: {
            WALLET_NETWORK: 1,
            WALLET_ADDRESS: 'watch-address',
            SEND_DESTINATIONS: false,
            ADS_DISABLE: false,
            IGNORE_SUBMIT: false,
            TRANSACTION_SIZE_GUARD: { isCurrent() { return true; } }
        },
        beginTransactionSizeUpdate() { return 1; },
        generateTransaction(callback) { callback({ result: 'unsigned-transaction' }); },
        getWalletAddressInfo() { return { type: 3 }; },
        signTransaction() { throw new Error("Invalid derivation path: m/0'/0/null"); },
        bitcoinjs: {
            Transaction: {
                fromHex(value) {
                    assert.equal(value, 'unsigned-transaction');
                    return { virtualSize() { return 100; } };
                }
            }
        },
        updateTransactionStatus(status) { events.push(['status', status]); },
        updateMinersFee() { events.push(['fee']); },
        $(selector) {
            return {
                addClass() {},
                removeClass(value) { events.push(['enabled', selector, value]); },
                val(value) { events.push(['value', selector, value]); }
            };
        }
    };
    return { sandbox, events };
}

test('watch-only fee estimation uses unsigned size and private-key view reports no key', () => {
    const oldSource = readHeadCopy('js/freewallet-desktop.js');
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const oldEstimate = createFeeEstimationSandbox();
    const currentEstimate = createFeeEstimationSandbox();

    assert.throws(
        () => loadFunction(oldSource, 'updateTransactionSize', oldEstimate.sandbox)(0),
        /Invalid derivation path/
    );
    assert.doesNotThrow(() => loadFunction(currentSource, 'updateTransactionSize', currentEstimate.sandbox)(0));
    assert.deepEqual(
        currentEstimate.events.filter((event) => event[0] === 'value'),
        [['value', '#tx-size', 300], ['value', '#tx-hex', 'unsigned-transaction']]
    );
    assert.equal(currentEstimate.sandbox.FW.IGNORE_SUBMIT, false);
    assert.equal(currentEstimate.events.some((event) => event[0] === 'enabled'), true);

    const keySandbox = {
        FW: { WALLET_KEYS: {}, WALLET_ADDRESSES: [{ address: 'watch-address', type: 3, index: null }] },
        getWallet() { return 'wallet-seed'; },
        getWalletAddressInfo() { return { type: 3, index: null }; },
        bc: {
            HDPrivateKey: {
                fromSeed() {
                    return { derive(pathValue) { throw new Error(`Invalid derivation path: ${pathValue}`); } };
                }
            },
            Networks: { livenet: {} }
        }
    };
    assert.throws(
        () => loadFunction(oldSource, 'getPrivateKey', keySandbox)('mainnet', 'watch-address'),
        /Invalid derivation path/
    );
    assert.equal(loadFunction(currentSource, 'getPrivateKey', keySandbox)('mainnet', 'watch-address'), false);

    const oldDialog = {
        FW: { WALLET_ADDRESS: 'watch-address', WALLET_NETWORK: 1 },
        getWalletAddressInfo() { return { type: 3 }; },
        ss: { getItem() { return 'wallet'; } },
        getPrivateKey() { throw new Error('watch-only key lookup'); },
        BootstrapDialog: { show(options) { options.message(); } },
        $() { return { append() { return this; } }; },
        dialogMessage() {}
    };
    assert.throws(
        () => loadFunction(oldSource, 'dialogViewPrivateKey', oldDialog)('watch-address'),
        /watch-only key lookup/
    );
    const messages = [];
    const currentDialog = {
        FW: { WALLET_ADDRESS: 'watch-address', WALLET_NETWORK: 1 },
        getWalletAddressInfo() { return { type: 3 }; },
        dialogMessage(title, message) { messages.push([title, message]); },
        BootstrapDialog: { show() { throw new Error('private-key dialog must not open'); } }
    };
    loadFunction(currentSource, 'dialogViewPrivateKey', currentDialog)('watch-address');
    assert.deepEqual(messages, [['Watch-only Address', 'A watch-only address has no private key in this wallet.']]);
});

function readFixture(name) {
    return JSON.parse(fs.readFileSync(path.join(root, 'tests', 'fixtures', name), 'utf8'));
}

function readTextFixture(name) {
    return fs.readFileSync(path.join(root, 'tests', 'fixtures', name), 'utf8');
}

function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

function jqueryFixtureSandbox(network, responses) {
    const urls = [];
    const sandbox = {
        Array,
        FW: { WALLET_NETWORK: network, WALLET_ADDRESS: 'fallback-address' },
        Math,
        isFinite,
        numeral(value) {
            return { format() { return Number(value).toFixed(8); } };
        },
        $: {
            getJSON(url, callback) {
                urls.push(url);
                if(Object.hasOwn(responses, url))
                    callback(structuredClone(responses[url]));
                return { always(done) { done(); } };
            }
        }
    };
    return { sandbox, urls };
}

function loadBtcReaders(source, sandbox) {
    if(source.includes('function getEsploraAPI(')) {
        sandbox.getEsploraAPI = loadFunction(source, 'getEsploraAPI', sandbox);
        sandbox.getEsploraBalance = loadFunction(source, 'getEsploraBalance', sandbox);
    }
    return {
        balance: loadFunction(source, 'getBTCBalance', sandbox),
        history: loadFunction(source, 'getBTCHistory', sandbox)
    };
}

test('Esplora balance accounting uses live mainnet and testnet4 response fields', () => {
    const oldSource = readHeadCopy('js/freewallet-desktop.js');
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const mainAddress = 'bc1qvqefx7ul3mwy09etzgnnn77wqsa0k2yl4wssj9';
    const testAddress = 'muL1PNBGvy2qVjt3xqww1WkqukEYH95brH';
    const mainFixture = readFixture('esplora-mainnet-address.json');
    const testFixture = readFixture('esplora-testnet4-address.json');

    const oldMainUrl = `https://blockstream.info/api/address/${mainAddress}`;
    const oldMain = jqueryFixtureSandbox(1, { [oldMainUrl]: mainFixture });
    let oldBalance;
    loadBtcReaders(oldSource, oldMain.sandbox).balance(mainAddress, 'blockstream', (value) => { oldBalance = value; });
    assert.equal(oldBalance, false, 'HEAD reads fields that Esplora does not return');

    const mainUrl = `https://blockstream.info/api/address/${mainAddress}`;
    const main = jqueryFixtureSandbox(1, { [mainUrl]: mainFixture });
    let mainBalance;
    loadBtcReaders(currentSource, main.sandbox).balance(mainAddress, 'blockstream', (value) => { mainBalance = value; });
    assert.equal(mainBalance, 4698);
    assert.deepEqual(main.urls, [mainUrl]);

    const oldTestUrl = `https://blockstream.info/testnet/api/address/${testAddress}`;
    const oldTest = jqueryFixtureSandbox(2, { [oldTestUrl]: testFixture });
    let oldTestBalance;
    loadBtcReaders(oldSource, oldTest.sandbox).balance(testAddress, 'blockstream', (value) => { oldTestBalance = value; });
    assert.equal(oldTestBalance, false);
    assert.deepEqual(oldTest.urls, [oldTestUrl], 'HEAD selects testnet3');

    for(const provider of ['blockstream', 'mempool']) {
        const host = provider === 'blockstream' ? 'https://blockstream.info' : 'https://mempool.space';
        const url = `${host}/testnet4/api/address/${testAddress}`;
        const setup = jqueryFixtureSandbox(2, { [url]: testFixture });
        let balance;
        loadBtcReaders(currentSource, setup.sandbox).balance(testAddress, provider, (value) => { balance = value; });
        assert.equal(balance, 2546);
        assert.deepEqual(setup.urls, [url]);
    }
});

test('SoChain v3 balance parsing replaces the retired v2 and indexd paths', () => {
    const oldSource = readHeadCopy('js/freewallet-desktop.js');
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const address = 'bc1qvqefx7ul3mwy09etzgnnn77wqsa0k2yl4wssj9';
    const fixture = readFixture('sochain-mainnet-balance.json');
    const oldUrl = `https://chain.so/api/v2/get_address_balance/BTC/${address}`;
    const oldSetup = jqueryFixtureSandbox(1, { [oldUrl]: fixture });
    let oldBalance;
    loadBtcReaders(oldSource, oldSetup.sandbox).balance(address, 'chain.so', (value) => { oldBalance = value; });
    assert.equal(Number.isNaN(oldBalance), true, 'HEAD applies v2 fields to the v3 body');
    assert.deepEqual(oldSetup.urls, [oldUrl]);

    const url = `https://sochain.com/api/v3/balance/BTC/${address}`;
    const setup = jqueryFixtureSandbox(1, { [url]: fixture });
    let balance;
    loadBtcReaders(currentSource, setup.sandbox).balance(address, 'chain.so', (value) => { balance = value; });
    assert.equal(balance, 4698);
    assert.deepEqual(setup.urls, [url]);
    assert.doesNotMatch(currentSource, /public\.coindaddy\.io|chain\.so\/api\/v2/);
});

test('BTC history parses recorded Esplora and SoChain entries on both networks', () => {
    const oldSource = readHeadCopy('js/freewallet-desktop.js');
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const mainAddress = 'bc1qvqefx7ul3mwy09etzgnnn77wqsa0k2yl4wssj9';
    const testAddress = 'muL1PNBGvy2qVjt3xqww1WkqukEYH95brH';
    const mainFixture = readFixture('esplora-mainnet-history.json');
    const testFixture = readFixture('esplora-testnet4-history.json');

    const mainUrl = `https://blockstream.info/api/address/${mainAddress}/txs`;
    const main = jqueryFixtureSandbox(1, { [mainUrl]: mainFixture });
    let mainHistory;
    loadBtcReaders(currentSource, main.sandbox).history(mainAddress, 'blockstream', (value) => { mainHistory = value; });
    assert.deepEqual(main.urls, [mainUrl]);
    assert.equal(mainHistory.length, 1);
    assert.deepEqual(plain(mainHistory[0]), {
        hash: 'ac4a7be7e92bad89e0a44ad6a4c637d3a4908b3237cdbdb69f98692e692aced2',
        timestamp: 1796160542,
        quantity: '0.00004698'
    });

    const oldTestUrl = `https://blockstream.info/testnet/api/address/${testAddress}/txs`;
    const oldTest = jqueryFixtureSandbox(2, { [oldTestUrl]: testFixture });
    loadBtcReaders(oldSource, oldTest.sandbox).history(testAddress, 'blockstream', () => {});
    assert.deepEqual(oldTest.urls, [oldTestUrl], 'HEAD selects testnet3 history');

    for(const provider of ['blockstream', 'mempool']) {
        const host = provider === 'blockstream' ? 'https://blockstream.info' : 'https://mempool.space';
        const url = `${host}/testnet4/api/address/${testAddress}/txs`;
        const setup = jqueryFixtureSandbox(2, { [url]: testFixture });
        let history;
        loadBtcReaders(currentSource, setup.sandbox).history(testAddress, provider, (value) => { history = value; });
        assert.deepEqual(setup.urls, [url]);
        assert.deepEqual(plain(history.map((entry) => entry.quantity)), ['0.00000546', '0.00002000']);
        assert.deepEqual(plain(history.map((entry) => entry.timestamp)), [1796166436, 1796160599]);
    }

    const sochainFixture = readFixture('sochain-mainnet-history.json');
    const sochainUrl = `https://sochain.com/api/v3/transactions/BTC/${mainAddress}`;
    const sochain = jqueryFixtureSandbox(1, { [sochainUrl]: sochainFixture });
    let sochainHistory;
    loadBtcReaders(currentSource, sochain.sandbox).history(mainAddress, 'chain.so', (value) => { sochainHistory = value; });
    assert.deepEqual(sochain.urls, [sochainUrl]);
    assert.deepEqual(plain(sochainHistory[0]), {
        hash: 'ac4a7be7e92bad89e0a44ad6a4c637d3a4908b3237cdbdb69f98692e692aced2',
        timestamp: 1796160542,
        quantity: '0.00004698'
    });

    const sourceAddress = 'muiK8xsGRscw7S9cATx2ywEPiPjiVNAfmS';
    const testnetSochainFixture = readFixture('sochain-testnet4-history.json');
    const testnetSochainUrl = `https://sochain.com/api/v3/transactions/BTCTEST/${sourceAddress}`;
    const testnetSochain = jqueryFixtureSandbox(2, { [testnetSochainUrl]: testnetSochainFixture });
    let sourceHistory;
    loadBtcReaders(currentSource, testnetSochain.sandbox).history(sourceAddress, 'chain.so', (value) => { sourceHistory = value; });
    assert.deepEqual(testnetSochain.urls, [testnetSochainUrl]);
    assert.deepEqual(plain(sourceHistory.find((entry) => entry.hash === '368d3b859591c0a7c78601ecb533d043252b825b5cca7b7fccfeea8135d5dd75')), {
        hash: '368d3b859591c0a7c78601ecb533d043252b825b5cca7b7fccfeea8135d5dd75',
        timestamp: 1796160599,
        quantity: '-0.00002460'
    });
});

function captureProviderOrder(source, functionName, network, results) {
    const calls = [];
    const sandbox = {
        Array,
        FW: { WALLET_NETWORK: network },
        getBTCBalance(address, provider, callback) {
            calls.push(provider);
            callback(results[provider]);
        },
        getBTCHistory(address, provider, callback) {
            calls.push(provider);
            callback(results[provider]);
        }
    };
    let value;
    loadFunction(source, functionName, sandbox)('address', (result) => { value = result; });
    return { calls, value };
}

test('BTC balance and history failovers start on the correct chain', () => {
    const oldSource = readHeadCopy('js/freewallet-desktop.js');
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const failed = { blockcypher: false, blockstream: false, mempool: false, 'chain.so': false, indexd: false };

    assert.deepEqual(captureProviderOrder(oldSource, 'updateBTCBalance', 2, { ...failed, blockcypher: 1 }).calls, ['blockcypher']);
    assert.deepEqual(captureProviderOrder(oldSource, 'updateBTCHistory', 2, { ...failed, blockcypher: [] }).calls, ['blockcypher']);

    const testBalance = captureProviderOrder(currentSource, 'updateBTCBalance', 2, { ...failed, mempool: 2546 });
    assert.deepEqual(testBalance.calls, ['blockstream', 'mempool']);
    assert.equal(testBalance.value, 2546);
    const testHistory = captureProviderOrder(currentSource, 'updateBTCHistory', 2, { ...failed, mempool: [{ hash: 'testnet4' }] });
    assert.deepEqual(testHistory.calls, ['blockstream', 'mempool']);
    assert.deepEqual(testHistory.value, [{ hash: 'testnet4' }]);

    const mainBalance = captureProviderOrder(currentSource, 'updateBTCBalance', 1, { ...failed, blockstream: 4698 });
    assert.deepEqual(mainBalance.calls, ['blockcypher', 'blockstream']);
    assert.equal(mainBalance.value, 4698);
    const mainHistory = captureProviderOrder(currentSource, 'updateBTCHistory', 1, { ...failed, blockstream: [{ hash: 'mainnet' }] });
    assert.deepEqual(mainHistory.calls, ['blockcypher', 'blockstream']);
    assert.deepEqual(mainHistory.value, [{ hash: 'mainnet' }]);
});

function captureBroadcast(source, network) {
    const requests = [];
    const callbacks = [];
    const txid = 'a'.repeat(64);
    const jquery = {
        ajax(options) {
            requests.push(options);
            if(requests.length === 1) {
                options.complete({ status: 503 });
            } else if(network === 'testnet') {
                options.complete({ status: 200, responseText: `${txid}\n`, responseJSON: { tx: { hash: txid } } });
            } else {
                options.complete({ responseJSON: { tx: { hash: txid } } });
            }
        }
    };
    const sandbox = {
        FW: { BROADCAST_LOCK: false, EXPLORER_API: 'https://explorer.invalid' },
        $: jquery,
        cbError(value, message) { throw new Error(message); },
        console: { log() {} },
        setTimeout() {}
    };
    loadFunction(source, 'broadcastTransaction', sandbox)(network, 'deadbeef', (value) => callbacks.push(value));
    return { requests, callbacks, txid };
}

test('broadcast fallback posts testnet4 text and keeps mainnet JSON', () => {
    const oldSource = readHeadCopy('js/freewallet-desktop.js');
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const oldTest = captureBroadcast(oldSource, 'testnet');
    assert.equal(oldTest.requests[1].url, 'https://api.blockcypher.com/v1/btc/test3/txs/push');

    const testnet = captureBroadcast(currentSource, 'testnet');
    assert.equal(testnet.requests[1].url, 'https://mempool.space/testnet4/api/tx');
    assert.equal(testnet.requests[1].data, 'deadbeef');
    assert.equal(testnet.requests[1].contentType, 'text/plain');
    assert.equal(testnet.requests[1].processData, false);
    assert.deepEqual(testnet.callbacks, [testnet.txid]);

    const mainnet = captureBroadcast(currentSource, 'mainnet');
    assert.equal(mainnet.requests[1].url, 'https://api.blockcypher.com/v1/btc/main/txs/push');
    assert.equal(mainnet.requests[1].data, JSON.stringify({ tx: 'deadbeef' }));
    assert.equal(mainnet.requests[1].contentType, 'application/json');
    assert.equal(mainnet.requests[1].processData, false);
    assert.deepEqual(mainnet.callbacks, [mainnet.txid]);
});

test('Bitcoin block height comes from mainnet and testnet4 Esplora tips', () => {
    const oldSource = readHeadCopy('js/freewallet-desktop.js');
    const currentSource = readCurrent('js/freewallet-desktop.js');
    for(const setup of [
        { network: 1, fixture: 'esplora-mainnet-height.txt', expected: 978387, url: 'https://blockstream.info/api/blocks/tip/height' },
        { network: 2, fixture: 'esplora-testnet4-height.txt', expected: 164309, url: 'https://blockstream.info/testnet4/api/blocks/tip/height' }
    ]) {
        const urls = [];
        const sandbox = {
            FW: { WALLET_NETWORK: setup.network },
            Number,
            $: {
                get(url, callback) {
                    urls.push(url);
                    callback(readTextFixture(setup.fixture));
                    return { always(done) { done(); } };
                }
            }
        };
        sandbox.getEsploraAPI = loadFunction(currentSource, 'getEsploraAPI', sandbox);
        const getBitcoinBlockHeight = loadFunction(currentSource, 'getBitcoinBlockHeight', sandbox);
        let height;
        getBitcoinBlockHeight('blockstream', (value) => { height = value; });
        assert.equal(height, setup.expected);
        assert.deepEqual(urls, [setup.url]);
    }

    const stored = {};
    const explorerData = {
        fee_info: { optimal: 2000, medium_priority: 1000, low_priority: 500 },
        network_info: { testnet: { block_height: 3523909 } },
        currency_info: { BTC: { price_usd: 100000 } }
    };
    const oldSandbox = {
        FW: { EXPLORER_API: 'https://classic-testnet.tokenscan.io', NETWORK_INFO: {} },
        Date: { now() { return 1800000000000; } },
        JSON,
        ls: {
            getItem() { return 0; },
            setItem() {}
        },
        shouldRefreshNetworkInfo() { return true; },
        updateWalletOptions() {},
        $: {
            getJSON(url, callback) {
                callback(structuredClone(explorerData));
            }
        }
    };
    loadFunction(oldSource, 'updateNetworkInfo', oldSandbox)(true);
    assert.equal(oldSandbox.FW.NETWORK_INFO.network_info.testnet.block_height, 3523909, 'HEAD keeps the unrelated explorer height');

    const sandbox = {
        FW: { WALLET_NETWORK: 2, EXPLORER_API: 'https://classic-testnet.tokenscan.io', NETWORK_INFO: {} },
        Date: { now() { return 1800000000000; } },
        JSON,
        ls: {
            getItem() { return 0; },
            setItem(key, value) { stored[key] = value; }
        },
        shouldRefreshNetworkInfo() { return true; },
        getBitcoinBlockHeight(provider, callback) {
            assert.equal(provider, 'blockstream');
            callback(164309);
        },
        updateWalletOptions() { stored.updated = true; },
        $: {
            getJSON(url, callback) {
                assert.equal(url, 'https://classic-testnet.tokenscan.io/api/network');
                callback(structuredClone(explorerData));
                return { fail() {} };
            }
        }
    };
    loadFunction(currentSource, 'updateNetworkInfo', sandbox)(true);
    assert.equal(sandbox.FW.NETWORK_INFO.network_info.testnet.block_height, 164309);
    assert.deepEqual(sandbox.FW.NETWORK_INFO.fee_info, explorerData.fee_info);
    assert.equal(JSON.parse(stored.networkInfo).network_info.testnet.block_height, 164309);
    assert.equal(stored.updated, true);
});

function captureNumericTokenName(source, staleName, typedName) {
    const marker = "$('#token-name').change(function(e){";
    const markerStart = source.indexOf(marker);
    assert.notEqual(markerStart, -1, 'token name change handler must exist');
    const functionStart = source.indexOf('function(e)', markerStart);
    const openingBrace = source.indexOf('{', functionStart);
    let depth = 0;
    let end = openingBrace;
    for(; end < source.length; end++) {
        if(source[end] === '{') depth++;
        if(source[end] === '}') depth--;
        if(depth === 0) break;
    }

    const field = {
        value: typedName,
        val(nextValue) {
            if(arguments.length)
                this.value = nextValue;
            return this.value;
        }
    };
    const jquery = function(selector) {
        if(selector === field || selector === '#token-name')
            return field;
        if(selector === '#token-type')
            return { val() { return 'Numeric'; } };
        throw new Error(`Unexpected selector: ${selector}`);
    };
    let requestedUrl;
    jquery.getJSON = function(url) {
        requestedUrl = url;
        return {};
    };
    const sandbox = {
        $: jquery,
        FW: { EXPLORER_API: 'https://explorer.invalid' },
        name: staleName
    };
    vm.runInNewContext(
        `result = ${source.slice(functionStart, end + 1)};`,
        sandbox
    );
    sandbox.result.call(field, {});
    return { fieldValue: field.value, requestedUrl, leakedName: sandbox.name };
}

function captureMarketLoopName(source, initialName) {
    const table = {
        clear() {},
        page: { len() {} },
        rows: { add() {} },
        draw() {}
    };
    const sandbox = {
        name: initialName,
        FW: {
            EXCHANGE_MARKETS: { last_updated: [1, '', 0, 0, 0, 0, 0] },
            WALLET_NETWORK: 1,
            MARKET_OPTIONS: []
        },
        getMarketsRowCount() { return 5; },
        $(selector) {
            if(selector === '#markets-small')
                return { length: 0 };
            return { length: 1, DataTable() { return table; } };
        }
    };
    loadFunction(source, 'updateMarketsView', sandbox)('BTC');
    return sandbox.name;
}

test('numeric token names stay local and preserve the typed A-name', () => {
    const oldTokenSource = readHeadCopy('html/issuance/token.html');
    const currentTokenSource = readCurrent('html/issuance/token.html');
    const oldWalletSource = readHeadCopy('js/freewallet-desktop.js');
    const currentWalletSource = readCurrent('js/freewallet-desktop.js');
    const typedName = 'A1662057062116639700';
    const staleName = 'last_updated';
    const oldResult = captureNumericTokenName(oldTokenSource, staleName, typedName);
    const currentResult = captureNumericTokenName(currentTokenSource, staleName, typedName);

    assert.throws(
        () => assert.equal(oldResult.fieldValue, typedName),
        assert.AssertionError
    );
    assert.equal(oldResult.fieldValue, staleName);
    assert.equal(oldResult.requestedUrl, `https://explorer.invalid/api/asset/${staleName}`);
    assert.deepEqual(currentResult, {
        fieldValue: typedName,
        requestedUrl: `https://explorer.invalid/api/asset/${typedName}`,
        leakedName: staleName
    });
    assert.equal(captureMarketLoopName(oldWalletSource, 'untouched'), staleName);
    assert.equal(captureMarketLoopName(currentWalletSource, 'untouched'), 'untouched');
    assert.match(oldWalletSource, /for\( name in FW\.EXCHANGE_MARKETS\)/);
    assert.doesNotMatch(currentWalletSource, /for\( name in FW\.EXCHANGE_MARKETS\)/);
    assert.match(currentWalletSource, /for\(var name in FW\.EXCHANGE_MARKETS\)/);
});

function createAssetInfoSandbox() {
    const requests = [];
    const jquery = {
        getJSON(url, success) {
            const doneHandlers = [];
            const failHandlers = [];
            if(typeof success === 'function') doneHandlers.push(success);
            const request = {
                done(handler) { doneHandlers.push(handler); return request; },
                fail(handler) { failHandlers.push(handler); return request; },
                resolve(value) { doneHandlers.forEach((handler) => handler(value)); },
                reject(value) { failHandlers.forEach((handler) => handler(value)); }
            };
            requests.push({ url, request });
            return request;
        }
    };
    return {
        sandbox: {
            FW: {
                WALLET_NETWORK: 1,
                NETWORK_INFO: { network_info: { mainnet: { block_height: 100 } } },
                ASSET_INFO: {},
                ASSET_INFO_INFLIGHT: {},
                EXPLORER_API: 'https://example.invalid'
            },
            $: jquery
        },
        requests
    };
}

test('asset lookup failures do not cache placeholders and missing estimates stay blank', () => {
    const oldSource = readHeadCopy('js/freewallet-desktop.js');
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const oldSetup = createAssetInfoSandbox();
    const currentSetup = createAssetInfoSandbox();
    const oldGetAssetInfo = loadFunction(oldSource, 'getAssetInfo', oldSetup.sandbox);
    const currentGetAssetInfo = loadFunction(currentSource, 'getAssetInfo', currentSetup.sandbox);
    const oldSuccess = [];
    const oldFailures = [];
    const currentSuccess = [];
    const currentFailures = [];

    oldGetAssetInfo('TOKEN', (value) => oldSuccess.push(value), false, () => oldFailures.push('first'));
    oldGetAssetInfo('TOKEN', (value) => oldSuccess.push(value), false, () => oldFailures.push('second'));
    assert.equal(oldSetup.requests.length, 1);
    assert.equal(JSON.stringify(oldSuccess), '[{}]');
    oldSetup.requests[0].request.reject({ status: 429 });
    assert.equal(Object.hasOwn(oldSetup.sandbox.FW.ASSET_INFO, 'TOKEN'), true);
    assert.deepEqual(oldFailures, ['first']);

    currentGetAssetInfo('TOKEN', (value) => currentSuccess.push(value), false, () => currentFailures.push('first'));
    currentGetAssetInfo('TOKEN', (value) => currentSuccess.push(value), false, () => currentFailures.push('second'));
    assert.equal(currentSetup.requests.length, 1);
    assert.deepEqual(currentSuccess, []);
    currentSetup.requests[0].request.reject({ status: 429 });
    assert.equal(Object.hasOwn(currentSetup.sandbox.FW.ASSET_INFO, 'TOKEN'), false);
    assert.equal(Object.hasOwn(currentSetup.sandbox.FW.ASSET_INFO_INFLIGHT, 'TOKEN'), false);
    assert.deepEqual(currentFailures, ['first', 'second']);
    const retrySuccess = [];
    currentGetAssetInfo('TOKEN', (value) => retrySuccess.push(value.asset), false, () => {});
    assert.equal(currentSetup.requests.length, 2);
    assert.equal(Object.hasOwn(currentSetup.sandbox.FW.ASSET_INFO, 'TOKEN'), false);
    currentSetup.requests[1].request.resolve({ asset: 'TOKEN', divisible: true });
    assert.deepEqual(retrySuccess, ['TOKEN']);
    assert.equal(currentSetup.sandbox.FW.ASSET_INFO.TOKEN.block, 100);
    currentGetAssetInfo('TOKEN', (value) => retrySuccess.push(value.asset), false, () => {});
    assert.equal(currentSetup.requests.length, 2);
    assert.deepEqual(retrySuccess, ['TOKEN', 'TOKEN']);

    const oldAmount = readHeadCopy('html/fields/amount.html');
    const currentAmount = readCurrent('html/fields/amount.html');
    const amountValues = [];
    const amountSandbox = {
        FW: { ASSET_INFO: {} },
        btc_info: { price_usd: 50000 },
        numeral(value) {
            assert.notEqual(value, undefined);
            return { value() { return Number(value); }, format() { return String(value); } };
        },
        isFinite,
        $(selector) {
            assert.equal(selector, '#amount-value');
            return {
                prop() { return false; },
                val(value) { amountValues.push(value); }
            };
        }
    };
    assert.throws(() => loadFunction(oldAmount, 'updateSendValue', amountSandbox)('1'));
    assert.doesNotThrow(() => loadFunction(currentAmount, 'updateSendValue', amountSandbox)('1'));
    assert.equal(amountValues.at(-1), '');

    const oldSelect = readHeadCopy('html/fields/token-name-select.html');
    const currentSelect = readCurrent('html/fields/token-name-select.html');
    assert.match(oldSelect, /if\(o\.estimated_value\.btc==/);
    assert.match(currentSelect, /!o\.estimated_value \|\| !o\.estimated_value\.btc \|\|/);
});

function createIssuanceSandbox(formSelector, values) {
    const calls = [];
    const messages = [];
    let lookup;
    const sandbox = {
        FW: { WALLET_NETWORK: 1, ASSET_INFO: {} },
        array2Object() { return values; },
        getSatoshis(value) { return Number(value || 0) * 100000000; },
        getAssetInfo(asset, success, force, failure) {
            lookup = { asset, success, force, failure };
        },
        createIssuance(...args) { calls.push(args); },
        cpIssuance(...args) { calls.push(args); },
        dialogMessage(title, message) { messages.push([title, message]); },
        Math,
        $(selector) {
            assert.equal(selector, formSelector);
            return { serializeArray() { return []; } };
        }
    };
    return { sandbox, calls, messages, get lookup() { return lookup; } };
}

test('description change and supply lock wait for verified divisibility', () => {
    const cases = [
        {
            file: 'html/issuance/description.html',
            selector: '#change-description-form',
            values: { name: 'TOKEN', source: 'source', amount: '0', 'fee-amount': '0.00001', description: 'new' }
        },
        {
            file: 'html/issuance/lock.html',
            selector: '#lock-supply-form',
            values: { name: 'TOKEN', source: 'source', 'fee-amount': '0.00001' }
        }
    ];

    for(const item of cases) {
        const oldSetup = createIssuanceSandbox(item.selector, item.values);
        loadFunction(readHeadCopy(item.file), 'generateTransaction', oldSetup.sandbox)(() => {}, false);
        assert.equal(oldSetup.calls.length, 1, `${item.file} previously composed immediately`);
        assert.equal(oldSetup.calls[0][4], false);

        const currentSetup = createIssuanceSandbox(item.selector, item.values);
        loadFunction(readCurrent(item.file), 'generateTransaction', currentSetup.sandbox)(() => {}, false);
        assert.equal(currentSetup.calls.length, 0, `${item.file} must wait for its lookup`);
        assert.equal(currentSetup.lookup.asset, 'TOKEN');
        assert.equal(currentSetup.lookup.force, false);
        currentSetup.lookup.success({ asset: 'TOKEN', divisible: true, description: 'preserve' });
        assert.equal(currentSetup.calls.length, 1);
        assert.equal(currentSetup.calls[0][4], true);
        if(item.file.endsWith('lock.html'))
            assert.equal(JSON.stringify(currentSetup.calls[0][5]), '{"lock":true,"value":"preserve"}');

        const failureSetup = createIssuanceSandbox(item.selector, item.values);
        const callbacks = [];
        loadFunction(readCurrent(item.file), 'generateTransaction', failureSetup.sandbox)((value) => callbacks.push(value), false);
        failureSetup.lookup.failure({ status: 429 });
        assert.equal(failureSetup.calls.length, 0);
        assert.deepEqual(callbacks, [false]);
        assert.equal(failureSetup.messages.length, 0, `${item.file} fee estimate must not pop an error`);

        const submitSetup = createIssuanceSandbox(item.selector, item.values);
        const submitted = [];
        loadFunction(readCurrent(item.file), 'generateTransaction', submitSetup.sandbox)((value) => submitted.push(value), true);
        submitSetup.lookup.failure({ status: 429 });
        assert.equal(submitSetup.calls.length, 0);
        assert.deepEqual(submitted, [false]);
        assert.match(submitSetup.messages[0][1], /Unable to retrieve token divisibility/);
    }
});

function createMinersFeeSandbox(feeInfo, size) {
    const values = {
        '#fee-priority': 'High',
        '#tx-size': size,
        '#fee-amount': undefined
    };
    const notices = [];
    const sandbox = {
        FW: {
            NETWORK_INFO: { fee_info: feeInfo },
            MINIMUM_TX_FEE: 1000,
            MINIMUM_TX_FEE_DEFAULT: 1000
        },
        lastFeePriority: null,
        lastMinersFeeInfo: null,
        isFinite,
        numeral(value) {
            if(value == null || !Number.isFinite(Number(value)))
                throw new Error(`formatNumber received ${value}`);
            return {
                value() { return Number(value); },
                format(format) {
                    return format === '0.00000000' ? Number(value).toFixed(8) : String(value);
                }
            };
        },
        displayMinersFeeInfo(notice) { notices.push(notice); },
        $(selector) {
            return {
                val(value) {
                    if(arguments.length) { values[selector] = value; return this; }
                    return values[selector];
                },
                change() {}
            };
        }
    };
    return { sandbox, values, notices };
}

test('missing fee estimates use a minimum or last known fee and show a notice', () => {
    const oldSource = readHeadCopy('html/fields/tx-fee.html');
    const currentSource = readCurrent('html/fields/tx-fee.html');
    const oldSetup = createMinersFeeSandbox(undefined, undefined);
    const currentSetup = createMinersFeeSandbox(undefined, undefined);

    assert.throws(() => loadFunction(oldSource, 'updateMinersFee', oldSetup.sandbox)(), /optimal/);
    const updateCurrent = loadFunction(currentSource, 'updateMinersFee', currentSetup.sandbox);
    assert.doesNotThrow(() => updateCurrent());
    assert.equal(currentSetup.values['#fee-amount'], '0.00001000');
    assert.match(currentSetup.notices.at(-1), /minimum transaction fee/);

    currentSetup.sandbox.FW.NETWORK_INFO.fee_info = { optimal: 2000, low_priority: 1000 };
    currentSetup.values['#tx-size'] = 250;
    updateCurrent();
    assert.equal(currentSetup.notices.at(-1), '');
    currentSetup.sandbox.FW.NETWORK_INFO.fee_info = undefined;
    updateCurrent();
    assert.match(currentSetup.notices.at(-1), /last known fee rate/);
});

function loadAssignedFunction(source, name, sandbox) {
    const marker = `var ${name} = function`;
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, `${name} must exist`);
    const functionStart = source.indexOf('function', start);
    const openingBrace = source.indexOf('{', functionStart);
    let depth = 0;
    let end = openingBrace;
    for(; end < source.length; end++) {
        if(source[end] === '{') depth++;
        if(source[end] === '}') depth--;
        if(depth === 0) break;
    }
    vm.runInNewContext(`result = (${source.slice(functionStart, end + 1)});`, sandbox);
    return sandbox.result;
}

test('fee formatting callers reject undefined inputs before numeral formatting', () => {
    const oldSource = readHeadCopy('html/fields/tx-fee.html');
    const currentSource = readCurrent('html/fields/tx-fee.html');
    const oldFee = createMinersFeeSandbox({ optimal: undefined, low_priority: undefined }, 256);
    const currentFee = createMinersFeeSandbox({ optimal: undefined, low_priority: undefined }, 256);

    assert.throws(
        () => loadFunction(oldSource, 'updateMinersFee', oldFee.sandbox)(),
        /formatNumber received/
    );
    assert.doesNotThrow(() => loadFunction(currentSource, 'updateMinersFee', currentFee.sandbox)());

    const displayValues = { '#tx-size': undefined, '#fee-amount': undefined };
    const displaySandbox = {
        isFinite,
        numeral(value) {
            if(value == null || !Number.isFinite(Number(value)))
                throw new Error(`formatNumber received ${value}`);
            return { format() { return String(value); } };
        },
        $(selector) {
            return {
                val() { return displayValues[selector]; },
                removeClass() { return this; },
                html() { return this; }
            };
        }
    };
    assert.throws(
        () => loadFunction(oldSource, 'displayMinersFeeInfo', displaySandbox)(),
        /formatNumber received/
    );
    assert.doesNotThrow(
        () => loadFunction(currentSource, 'displayMinersFeeInfo', displaySandbox)()
    );

    const oldValues = [];
    const currentValues = [];
    const formattingSandbox = (values) => ({
        btc_info: false,
        numeral(value) {
            if(value == null || !Number.isFinite(Number(value)))
                throw new Error(`formatNumber received ${value}`);
            return { value() { return Number(value); }, format() { return String(value); } };
        },
        $(selector) {
            assert.equal(selector, '#fee-value');
            return { val(value) { values.push(value); } };
        }
    });
    assert.throws(
        () => loadAssignedFunction(oldSource, 'updateTxFeeValue', formattingSandbox(oldValues))(undefined),
        /formatNumber received/
    );
    assert.doesNotThrow(
        () => loadAssignedFunction(currentSource, 'updateTxFeeValue', formattingSandbox(currentValues))(undefined)
    );
    assert.deepEqual(currentValues, ['']);
});

function strictNumeral(value) {
    const number = Number(String(value).replace(/,/g, ''));
    return {
        format(pattern) {
            if(!Number.isFinite(number))
                throw new TypeError('numeral cannot format a non-finite value');
            const decimals = pattern.includes('.') ? pattern.length - pattern.indexOf('.') - 1 : 0;
            return number.toFixed(decimals);
        },
        value() {
            return number;
        }
    };
}

function createMinersFeeSandboxForFees() {
    const values = {
        '#fee-priority': 'High',
        '#tx-size': '300',
        '#fee-amount': ''
    };
    const notices = [];
    return {
        values,
        notices,
        sandbox: {
            FW: { NETWORK_INFO: {}, MINIMUM_TX_FEE: 1000, MINIMUM_TX_FEE_DEFAULT: 1000 },
            lastFeePriority: null,
            lastMinersFeeInfo: null,
            numeral: strictNumeral,
            displayMinersFeeInfo(incomplete) { notices.push(incomplete); },
            $(selector) {
                return {
                    val(value) {
                        if(arguments.length) {
                            values[selector] = value;
                            return this;
                        }
                        return values[selector];
                    },
                    change() {}
                };
            }
        }
    };
}

test('missing network fee data uses the configured minimum and renders no NaN', () => {
    const oldSource = readHeadCopy('html/fields/tx-fee.html');
    const currentSource = readCurrent('html/fields/tx-fee.html');
    const oldFee = createMinersFeeSandboxForFees();
    const currentFee = createMinersFeeSandboxForFees();

    assert.throws(
        () => loadFunction(oldSource, 'updateMinersFee', oldFee.sandbox)(),
        /optimal/
    );
    assert.doesNotThrow(() => loadFunction(currentSource, 'updateMinersFee', currentFee.sandbox)());
    assert.equal(currentFee.values['#fee-amount'], '0.00001000');
    assert.equal(currentFee.notices.length, 1);
    assert.match(currentFee.notices[0], /minimum transaction fee/);

    const status = { html: '' };
    const displaySandbox = {
        numeral: strictNumeral,
        $(selector) {
            if(selector === '#tx-size' || selector === '#fee-amount')
                return { val() { return ''; } };
            return {
                removeClass() { return this; },
                html(value) { status.html = value; }
            };
        }
    };
    assert.throws(
        () => loadFunction(oldSource, 'displayMinersFeeInfo', displaySandbox)(),
        /non-finite/
    );
    assert.doesNotThrow(() => loadFunction(currentSource, 'displayMinersFeeInfo', displaySandbox)(currentFee.notices[0]));
    assert.match(status.html, /fee estimates are unavailable/);
    assert.doesNotMatch(status.html, /NaN/);
});

test('fee estimate finalization always restores submit state', () => {
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const estimate = createFeeEstimationSandbox();
    estimate.sandbox.updateMinersFee = function() {
        throw new Error('fee display failed');
    };

    assert.throws(
        () => loadFunction(currentSource, 'updateTransactionSize', estimate.sandbox)(0),
        /fee display failed/
    );
    assert.equal(estimate.sandbox.FW.ADS_DISABLE, false);
    assert.equal(estimate.sandbox.FW.IGNORE_SUBMIT, false);
    assert.equal(estimate.events.some((event) => event[0] === 'enabled'), true);
});

function createNetworkRetrySandbox() {
    const requests = [];
    const timers = [];
    const sandbox = {
        FW: { EXPLORER_API: 'https://example.invalid', NETWORK_INFO: {} },
        ls: {
            getItem() { return 0; },
            setItem() {}
        },
        shouldRefreshNetworkInfo() { return true; },
        Date: { now() { return 1000000; } },
        updateWalletOptions() {},
        clearTimeout() {},
        setTimeout(callback, delay) {
            timers.push({ callback, delay });
            return timers.length;
        },
        $: {
            getJSON(url, success) {
                const request = { url, success, failure: null };
                requests.push(request);
                return {
                    fail(callback) {
                        request.failure = callback;
                    }
                };
            }
        }
    };
    return { sandbox, requests, timers };
}

test('network information fetch retries failures with exponential backoff', () => {
    const oldSource = readHeadCopy('js/freewallet-desktop.js');
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const oldRetry = createNetworkRetrySandbox();
    const currentRetry = createNetworkRetrySandbox();

    loadFunction(oldSource, 'updateNetworkInfo', oldRetry.sandbox)(true);
    assert.equal(oldRetry.requests.length, 1);
    assert.equal(oldRetry.requests[0].failure, null);

    loadFunction(currentSource, 'updateNetworkInfo', currentRetry.sandbox)(true);
    assert.equal(currentRetry.requests.length, 1);
    assert.equal(typeof currentRetry.requests[0].failure, 'function');
    currentRetry.requests[0].failure();
    assert.equal(currentRetry.timers[0].delay, 1000);
    assert.equal(currentRetry.sandbox.FW.NETWORK_INFO_REQUEST_PENDING, false);
    currentRetry.timers[0].callback();
    assert.equal(currentRetry.requests.length, 2);
    currentRetry.requests[1].failure();
    assert.equal(currentRetry.timers[1].delay, 2000);

    const invalidResponse = createNetworkRetrySandbox();
    loadFunction(currentSource, 'updateNetworkInfo', invalidResponse.sandbox)(true);
    invalidResponse.requests[0].success({});
    assert.equal(invalidResponse.timers[0].delay, 1000);
    assert.deepEqual(invalidResponse.sandbox.FW.NETWORK_INFO, {});
});

function eachCollection(collection, callback) {
    if(Array.isArray(collection)) {
        collection.forEach((value, index) => callback(index, value));
        return;
    }
    Object.keys(collection || {}).forEach((key) => callback(key, collection[key]));
}

function createBtcpayCleanupSandbox() {
    const queued = [{ expire_index: 50 }];
    return {
        queued,
        sandbox: {
            FW: {
                NETWORK_INFO: {},
                BTCPAY_QUEUE: { mainnet: queued, testnet: [] },
                BTCPAY_ORDERS: { mainnet: {}, testnet: {} }
            },
            ls: { getItem() { return 0; }, setItem() {} },
            Date: { now() { return 0; } },
            getExplorerAPI() { return 'https://example.invalid'; },
            removeFromBtcpayOrders() {},
            $: { each: eachCollection, getJSON() { throw new Error('unexpected request'); } }
        }
    };
}

test('BTCPay queue and automatic fee survive missing network information', () => {
    const oldSource = readHeadCopy('js/freewallet-desktop.js');
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const oldCleanup = createBtcpayCleanupSandbox();
    const currentCleanup = createBtcpayCleanupSandbox();

    assert.throws(
        () => loadFunction(oldSource, 'cleanupBtcpay', oldCleanup.sandbox)(),
        /mainnet/
    );
    assert.doesNotThrow(() => loadFunction(currentSource, 'cleanupBtcpay', currentCleanup.sandbox)());
    assert.equal(currentCleanup.sandbox.FW.BTCPAY_QUEUE.mainnet, currentCleanup.queued);

    let capturedFee;
    const autoSandbox = {
        FW: {
            NETWORK_INFO: {},
            MINIMUM_TX_FEE: 1000,
            BTCPAY_INFLIGHT: {},
            BTCPAY_QUEUE: { mainnet: [] }
        },
        ss: { getItem(key) { return key === 'wallet' ? 'wallet' : null; } },
        FreeWalletDex: { claimBtcpay() { return true; } },
        getSatoshis() { throw new Error('missing network fee must not be calculated'); },
        cpBtcpay(network, source, id, fee) { capturedFee = fee; }
    };
    const order = { tx0_hash: 'a', tx1_hash: 'b', source: 'source' };
    assert.throws(
        () => loadFunction(oldSource, 'autoBtcpay', autoSandbox)('mainnet', order),
        /optimal/
    );
    assert.doesNotThrow(() => loadFunction(currentSource, 'autoBtcpay', autoSandbox)('mainnet', order));
    assert.equal(capturedFee, 1000);
});

function loadAnonymousCallback(source, marker, sandbox) {
    const markerIndex = source.indexOf(marker);
    assert.notEqual(markerIndex, -1, `${marker} must exist`);
    const functionIndex = source.indexOf('function', markerIndex);
    const openingBrace = source.indexOf('{', functionIndex);
    let depth = 0;
    let end = openingBrace;
    for(; end < source.length; end++) {
        if(source[end] === '{') depth++;
        if(source[end] === '}') depth--;
        if(depth === 0) break;
    }
    vm.runInNewContext(`result = ${source.slice(functionIndex, end + 1)};`, sandbox);
    return sandbox.result;
}

function createDonationSandbox() {
    const values = { donation: '0.00001000', usd: 'unchanged' };
    const element = {};
    const sandbox = {
        FW: { DONATE_AMOUNT: 1000, DONATE_DEFAULT: 1000 },
        ls: { removeItem() {}, setItem() {} },
        getAssetPrice() { return false; },
        numeral: strictNumeral,
        $(selector) {
            if(selector === element) {
                return {
                    val(value) {
                        if(arguments.length) values.donation = value;
                        return values.donation;
                    }
                };
            }
            assert.equal(selector, '#donate-value');
            return { val(value) { values.usd = value; } };
        }
    };
    return { sandbox, values, element };
}

test('settings and BTC balance omit USD when the BTC price is missing', () => {
    const oldSettings = readHeadCopy('html/settings.html');
    const currentSettings = readCurrent('html/settings.html');
    const oldDonation = createDonationSandbox();
    const currentDonation = createDonationSandbox();
    const marker = "$('#donate-amount').change(";

    assert.throws(
        () => loadAnonymousCallback(oldSettings, marker, oldDonation.sandbox).call(oldDonation.element),
        /non-finite/
    );
    assert.doesNotThrow(
        () => loadAnonymousCallback(currentSettings, marker, currentDonation.sandbox).call(currentDonation.element)
    );
    assert.equal(currentDonation.values.usd, '');

    function runBalance(source) {
        const sandbox = {
            FW: { WALLET_ADDRESS: 'address', TEMP_BALANCES: null, WALLET_BALANCES: [] },
            getAddressBalance() { return {}; },
            getAssetPrice(asset) { return asset === 'BTC' ? false : { price_btc: 1 }; },
            updateBalances(address, network, force, callback) { callback(); },
            updateBTCBalance(address, callback) { callback(100000000); },
            updateBalancesList() {},
            numeral: strictNumeral,
            ls: { setItem() {} },
            Date: { now() { return 1000000; } }
        };
        loadFunction(source, 'updateWalletBalances', sandbox)('address', true);
        return sandbox.FW.TEMP_BALANCES;
    }

    assert.throws(() => runBalance(readHeadCopy('js/freewallet-desktop.js')), /non-finite/);
    const balance = runBalance(readCurrent('js/freewallet-desktop.js'));
    assert.equal(balance.data[0].estimated_value.usd, '');
});

test('empty token picker disables value fields without looking up an absent asset', () => {
    const oldSource = readHeadCopy('html/fields/token-name-select.html');
    const currentSource = readCurrent('html/fields/token-name-select.html');
    const disabled = {};
    const sandbox = {
        FW: {},
        getAssetPrice() { return {}; },
        $(selector) {
            return {
                prop(name, value) {
                    assert.equal(name, 'disabled');
                    disabled[selector] = value;
                }
            };
        }
    };
    const updateTokenNameAssetInfo = loadFunction(currentSource, 'updateTokenNameAssetInfo', sandbox);

    assert.match(oldSource, /if\(o\.estimated_value\.btc==/);
    assert.doesNotMatch(oldSource, /No tokens available/);
    assert.doesNotThrow(() => updateTokenNameAssetInfo(undefined));
    assert.equal(typeof sandbox.FW.ASSET_INFO, 'object');
    assert.notEqual(sandbox.FW.ASSET_INFO, null);
    assert.equal(Object.keys(sandbox.FW.ASSET_INFO).length, 0);
    assert.deepEqual(disabled, {
        '#amount-value': true,
        '#escrow-amount-value': true,
        '#give-amount-value': true
    });
    assert.match(currentSource, /No tokens available/);
    assert.match(currentSource, /if\(!val\)[\s\S]*updateTokenNameAssetInfo\(null\);[\s\S]*return;/);
});

test('minimum fee parser rejects malformed BTC amounts and preserves the saved value', () => {
    const oldSource = readHeadCopy('html/settings.html');
    const currentSource = readCurrent('html/settings.html');
    const minimumFeeToSatoshis = loadFunction(currentSource, 'minimumFeeToSatoshis');

    assert.match(oldSource, /numeral\(numeral\(val\)\.format\('0\.00000000'\)/);
    assert.equal(minimumFeeToSatoshis('0.00000250'), 250);
    assert.equal(minimumFeeToSatoshis('0.00010000'), 10000);
    assert.equal(Number.isNaN(minimumFeeToSatoshis('0.00001000.00000250')), true);
    assert.equal(Number.isNaN(minimumFeeToSatoshis('1e-8')), true);
    assert.equal(Number.isNaN(minimumFeeToSatoshis('0.000000001')), true);
    assert.match(currentSource, /Minimum Fee must be a BTC amount with up to 8 decimal places/);
});

test('locked settings changes restore network and auto-lock pickers', () => {
    const oldSource = readHeadCopy('html/settings.html');
    const currentSource = readCurrent('html/settings.html');
    const calls = [];
    const sandbox = { dialogCheckLocked() { return true; } };
    const rejectLockedSettingChange = loadFunction(currentSource, 'rejectLockedSettingChange', sandbox);
    const picker = { selectpicker(action, value) { calls.push([action, value]); } };

    assert.doesNotMatch(oldSource, /rejectLockedSettingChange/);
    assert.equal(rejectLockedSettingChange(picker, 'change wallet networks', 2), true);
    assert.deepEqual(calls, [['val', '2']]);
    assert.match(currentSource, /rejectLockedSettingChange\(\$\(this\), 'change wallet networks', FW\.WALLET_NETWORK\)/);
    assert.match(currentSource, /rejectLockedSettingChange\(\$\(this\), 'change wallet auto-lock time', FW\.WALLET_AUTOLOCK\)/);
});

test('numeric asset names use the full valid uint64 range', () => {
    const oldUtil = readHeadCopy('js/util.generic.js');
    const currentUtil = readCurrent('js/util.generic.js');
    const oldIssuance = readHeadCopy('html/issuance/token.html');
    const currentIssuance = readCurrent('html/issuance/token.html');
    const isValidNumericAssetName = loadFunction(currentUtil, 'isValidNumericAssetName');
    const generateNumericAssetName = loadFunction(currentUtil, 'generateNumericAssetName');
    const values = [[0, 0], [0xffffffff, 0xffffffff]];
    const randomSource = {
        getRandomValues(words) {
            const value = values.shift();
            words[0] = value[0];
            words[1] = value[1];
        }
    };
    const legacyName = 'A' + Math.floor(0.005 * 9999999999999999999);

    assert.doesNotMatch(oldUtil, /generateNumericAssetName/);
    assert.match(oldIssuance, /Math\.random\(\) \* 9999999999999999999/);
    assert.equal(legacyName.length >= 18, true);
    assert.equal(isValidNumericAssetName(legacyName), false);
    assert.equal(isValidNumericAssetName('A95428956661682177'), true);
    assert.equal(isValidNumericAssetName('A95428956661682176'), false);
    assert.equal(isValidNumericAssetName('A18446744073709551615'), true);
    assert.equal(isValidNumericAssetName('A18446744073709551616'), false);
    assert.equal(generateNumericAssetName(randomSource), 'A18446744073709551615');
    assert.match(currentIssuance, /isValidNumericAssetName\(vals\.name\)/);
    for(const file of ['html/issuance/token.html', 'html/issuance/description.html', 'html/send.html'])
        assert.doesNotMatch(readCurrent(file), /Math\.random\(\) \* 9999999999999999999/);
});

test('an empty token list keeps the asset cache an object so later lookups can still be cached', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '..', 'html', 'fields', 'token-name-select.html'), 'utf8');
    assert.match(source, /FW\.ASSET_INFO = o \|\| \{\};/);
    const FW = {};
    const assign = new Function('FW', 'o', 'FW.ASSET_INFO = o || {}; FW.ASSET_INFO.XCP = { block: 2 }; return FW.ASSET_INFO;');
    assert.equal(assign(FW, null).XCP.block, 2);
});

test('the market view does not call the depth chart before its partial loads', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '..', 'js', 'freewallet-desktop.js'), 'utf8');
    assert.match(source, /if\(typeof updateMarketDepthChart === 'function'\)\n\s+updateMarketDepthChart\(market, o\);/);
});

function renderTokenVideo(source, url, rejectMethodDispatch = true) {
    const created = [];

    function element(tag) {
        const value = {
            tag,
            attributes: {},
            children: [],
            attr(attributes) {
                Object.assign(this.attributes, attributes);
                return this;
            },
            append(child) {
                this.children.push(child);
                return this;
            },
            css() { return this; },
            draggable() {
                if(rejectMethodDispatch)
                    throw new Error('jQuery UI draggable method was called');
                return this;
            },
            width() {
                if(rejectMethodDispatch)
                    throw new Error('jQuery width method was called');
                return this;
            }
        };
        created.push(value);
        return value;
    }

    const selectors = new Map();
    function selector(value) {
        if(!selectors.has(value)) {
            selectors.set(value, {
                children: [],
                empty() {
                    this.children = [];
                    return this;
                },
                append(child) {
                    this.children.push(child);
                    return this;
                },
                hide() { return this; },
                show() { return this; }
            });
        }
        return selectors.get(value);
    }

    function jquery(value, properties) {
        if(typeof value === 'string' && /^<[a-z]+>$/.test(value)) {
            const result = element(value.slice(1, -1));
            Object.entries(properties || {}).forEach(([key, propertyValue]) => {
                if(typeof result[key] === 'function')
                    result[key](propertyValue);
                else
                    result.attributes[key] = propertyValue;
            });
            return result;
        }
        return selector(value);
    }

    const sandbox = {
        FW: { NFT_DATA: false },
        $: jquery,
        getArrayItemByType(items, type) {
            return items.find((item) => item.type === type);
        },
        safeHttpUrl(value) {
            return /^https?:\/\//.test(String(value)) ? value : '';
        }
    };
    const showAssetArtwork = loadFunction(source, 'showAssetArtwork', sandbox);
    showAssetArtwork({
        images: [],
        audio: [],
        video: [{ type: 'mov', data: url, name: '' }],
        description: ''
    });
    return created;
}

test('token video attributes do not dispatch jQuery UI methods', () => {
    const oldSource = readMediaPreChangeCopy();
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const url = 'https://example.invalid/token.mov';

    assert.throws(() => renderTokenVideo(oldSource, url), /draggable method was called/);
    const video = renderTokenVideo(currentSource, url).find((item) => item.tag === 'video');
    assert.equal(video.attributes.draggable, 'false');
    assert.equal(video.attributes.width, '100%');
});

test('QuickTime token videos use the Chromium-compatible MP4 source type', () => {
    const oldSource = readMediaPreChangeCopy();
    const currentSource = readCurrent('js/freewallet-desktop.js');
    const url = 'https://example.invalid/token.mov';

    const oldElement = renderTokenVideo(oldSource, url, false).find((item) => item.tag === 'source');
    assert.equal(oldElement.attributes.type, 'video/quicktime');
    const source = renderTokenVideo(currentSource, url).find((item) => item.tag === 'source');
    assert.deepEqual(source.attributes, { type: 'video/mp4', src: url });
});

test('balance estimates and the balances cache tolerate missing price data and a replaced cache', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '..', 'js', 'freewallet-desktop.js'), 'utf8');
    assert.match(source, /xcp: \(xcp_info && Number\(xcp_info\.price_btc\) > 0\)/);
    assert.match(source, /if\(!FW\.ASSET_INFO \|\| typeof FW\.ASSET_INFO !== 'object'\)\n\s+FW\.ASSET_INFO = \{\};/);
});

function runIssuanceFormEstimate(source, broadcast) {
    const dialogs = [];
    const results = [];
    const sandbox = {
        $: () => ({ serializeArray: () => [{ name: 'name', value: '' }, { name: 'fee-amount', value: '0.0001' }] }),
        array2Object: (list) => Object.fromEntries(list.map((item) => [item.name, item.value])),
        FW: { WALLET_NETWORK: 1 },
        getSatoshis: () => 0,
        getAssetInfo: () => { throw new Error('no lookup without a token name'); },
        dialogMessage: (title, message) => dialogs.push(`${title}: ${message}`)
    };
    const generate = loadFunction(source, 'generateTransaction', sandbox);
    generate((value) => results.push(value), broadcast);
    return { dialogs, results };
}

for (const file of ['html/issuance/description.html', 'html/issuance/lock.html']) {
    test(`${file} fee estimate without a token name shows no error dialog`, () => {
        const current = readCurrent(file);
        const previous = current.replace(/\n\s*\/\/ Report only on submit[^\n]*\n\s*if\(broadcast\)\n/, '\n');
        assert.notEqual(previous, current, 'pre-change source must differ from the current source');
        assert.equal(runIssuanceFormEstimate(previous, false).dialogs.length, 1, 'control: the pre-change form popped an error on open');
        const estimate = runIssuanceFormEstimate(current, false);
        assert.deepEqual(estimate, { dialogs: [], results: [false] });
        const submit = runIssuanceFormEstimate(current, true);
        assert.equal(submit.dialogs.length, 1);
        assert.deepEqual(submit.results, [false]);
    });
}

test('market depth chart draws when the order book arrived before its partial loaded', () => {
    const html = fs.readFileSync(path.join(root, 'html/exchange/charts/market-depth.html'), 'utf8');
    const open = html.indexOf('>', html.indexOf('<script')) + 1;
    const script = html.slice(open, html.lastIndexOf('</script>'));
    const previous = script.replace(/\/\/ Draw now if the order book arrived before this partial loaded\.\n[^\n]*\n[^\n]*\n/, '');
    assert.notEqual(previous, script, 'pre-change source must differ from the current source');
    const run = (source) => {
        const timers = [];
        const sandbox = {
            FW: { MARKET_NAME: 'XCP/BTC', MARKET_DATA: { 'XCP/BTC': { orderbook: { asks: [], bids: [] } } } },
            setTimeout: (fn, ms) => timers.push(ms),
            escapeHtml: (value) => String(value),
            JSON, $: Object.assign(() => ({ remove() {} }), { each: (obj, fn) => Object.keys(obj).forEach((key) => fn(Array.isArray(obj) ? Number(key) : key, obj[key])) })
        };
        vm.runInNewContext(source, sandbox);
        return timers.length;
    };
    assert.equal(run(previous), 0, 'control: the pre-change partial drew nothing');
    assert.equal(run(script), 1);
});

test('market price chart draws after its partial loads, and never before', () => {
    const source = fs.readFileSync(path.join(root, 'js/freewallet-desktop.js'), 'utf8');
    const market = fs.readFileSync(path.join(root, 'html/exchange/market.html'), 'utf8');
    assert.match(market, /market-chart-container'\)\.load\('html\/exchange\/charts\/' \+ chart \+ '\.html', drawLoadedMarketChart\)/);
    const run = (withData, defined) => {
        const drawn = [];
        const sandbox = { FW: { MARKET_NAME: 'XCP/BTC', MARKET_DATA: { 'XCP/BTC': withData ? { chart: [[1, 2]] } : {} } } };
        if (defined) sandbox.updateMarketChart = (name) => drawn.push(name);
        const draw = loadFunction(source, 'drawLoadedMarketChart', sandbox);
        draw();
        return drawn;
    };
    assert.deepEqual(run(true, true), ['XCP/BTC']);
    assert.deepEqual(run(false, true), []);
    assert.deepEqual(run(true, false), []);
});
