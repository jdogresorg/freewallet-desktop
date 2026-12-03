'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const useHead = process.env.RELEASE_FIX_USE_HEAD === '1';
const sourceCache = new Map();
let headRoot;

function sourceFor(relativePath) {
    if(sourceCache.has(relativePath))
        return sourceCache.get(relativePath);
    let source;
    if(useHead){
        if(!headRoot){
            const scratch = path.join(root, 'tmp');
            fs.mkdirSync(scratch, { recursive: true });
            headRoot = fs.mkdtempSync(path.join(scratch, 'release-fixes-head-'));
        }
        source = childProcess.execFileSync('git', ['show', 'HEAD:' + relativePath], {
            cwd: root,
            encoding: 'utf8'
        });
        fs.writeFileSync(path.join(headRoot, relativePath.replaceAll('/', '__')), source);
    } else {
        source = fs.readFileSync(path.join(root, relativePath), 'utf8');
    }
    sourceCache.set(relativePath, source);
    return source;
}

function loadFunction(relativePath, name, sandbox) {
    const source = sourceFor(relativePath);
    const start = source.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, name + ' must exist in ' + relativePath);
    const openingBrace = source.indexOf('{', start);
    let depth = 0;
    let end = openingBrace;
    for(; end < source.length; end++){
        if(source[end] === '{') depth++;
        if(source[end] === '}') depth--;
        if(depth === 0) break;
    }
    vm.runInNewContext(source.slice(start, end + 1), sandbox);
    return sandbox[name];
}

function callbackBodyAfter(relativePath, marker) {
    const source = sourceFor(relativePath);
    const markerStart = source.indexOf(marker);
    assert.notEqual(markerStart, -1, marker + ' must exist in ' + relativePath);
    const openingBrace = source.indexOf('{', markerStart + marker.length);
    let depth = 0;
    let end = openingBrace;
    for(; end < source.length; end++){
        if(source[end] === '{') depth++;
        if(source[end] === '}') depth--;
        if(depth === 0) break;
    }
    return source.slice(openingBrace, end + 1);
}

test('DEX quantities stay exact and cpOrder does not convert protocol units twice', () => {
    const orderCalls = [];
    const orderSandbox = {
        updateTransactionStatus() {},
        getSatoshis(value) { return 'converted:' + value; },
        createOrder(...args) {
            orderCalls.push(args.slice(0, 8));
            args[8]({});
        },
        getRawTransaction() { return null; },
        cbError() {}
    };
    const cpOrder = loadFunction('js/freewallet-desktop.js', 'cpOrder', orderSandbox);
    cpOrder('mainnet', 'source', 'XCP', 'BTC', '9007199254740993', '123', 100, 1000);

    const dexSandbox = {};
    vm.runInNewContext(sourceFor('js/dex-utils.js'), dexSandbox);
    const dex = dexSandbox.FreeWalletDex;
    const marketSource = sourceFor('html/exchange/market.html');
    assert.deepEqual({
        forwardedGet: orderCalls[0][4],
        forwardedGive: orderCalls[0][5],
        divisible: dex.toProtocolQuantity('90071992.54740993', true),
        indivisible: dex.toProtocolQuantity('9007199254740993', false),
        normalized: dex.normalizeAssetAmount
            ? dex.normalizeAssetAmount('90,071,992.54740993', true)
            : null,
        rejectsOverPrecision: dex.normalizeAssetAmount
            ? dex.normalizeAssetAmount('1.000000001', true) === null
            : false,
        marketPreservesString: /get_amount:\s+normalized_get_amount/.test(marketSource)
            && !/get_amount:\s+numeral\(get_amount\)\.format/.test(marketSource)
    }, {
        forwardedGet: '9007199254740993',
        forwardedGive: '123',
        divisible: '9007199254740993',
        indivisible: '9007199254740993',
        normalized: '90071992.54740993',
        rejectsOverPrecision: true,
        marketPreservesString: true
    });
});

test('MPMA asset lookup HTTP 429 failures finish with a clear invalid state', () => {
    const source = sourceFor('html/fields/send-list.html');
    const script = source.match(/<script>([\s\S]*?)<\/script>/)[1];
    const handlers = {};
    const values = { '#send-list': 'destination, XCP, 1' };
    const classes = new Set();
    const dialogs = [];
    let submitEnabled = false;
    const documentObject = {};

    function element(selector) {
        return {
            change(callback) { handlers[selector] = callback; return this; },
            val(value) {
                if(arguments.length){ values[selector] = value; return this; }
                return values[selector];
            },
            closest() { return this; },
            removeClass(value) {
                if(selector === '#btn-submit' && value === 'disabled') submitEnabled = true;
                classes.delete(value);
                return this;
            },
            addClass(value) { classes.add(value); return this; },
            attr() { return this; }
        };
    }

    const sandbox = {
        document: documentObject,
        TextEncoder,
        FW: {
            WALLET_ADDRESS: 'source',
            MPMA_VALID: true,
            IGNORE_SUBMIT: false,
            MPMA_ASSET_INFO: {}
        },
        FreewalletTransactionHelpers: {
            createLatestRequestGuard() {
                let latest = 0;
                return {
                    next() { latest++; return latest; },
                    isCurrent(request) { return request === latest; }
                };
            }
        },
        $(target) {
            if(target === documentObject) return { ready(callback) { callback(); } };
            return element(typeof target === 'string' ? target : target.selector);
        },
        async: {
            map(items, iterator, done) {
                const results = [];
                let remaining = items.length;
                let finished = false;
                if(!remaining) done(null, results);
                items.forEach((item, index) => {
                    iterator(item, (error, value) => {
                        if(finished) return;
                        if(error){ finished = true; done(error); return; }
                        results[index] = value;
                        remaining--;
                        if(!remaining) done(null, results);
                    });
                });
            }
        },
        isValidAddress() { return true; },
        beginTransactionSizeUpdate() { sandbox.FW.IGNORE_SUBMIT = true; },
        getAssetInfo(asset, success, force, failure) { if(failure) failure({ status: 429 }); },
        updateTransactionStatus() {},
        updateTransactionSize() {},
        dialogMessage(title, message) { dialogs.push(message); },
        errorListMessage(errors) { return errors.join(' '); }
    };

    vm.runInNewContext(script, sandbox);
    handlers['#send-list'].call({ selector: '#send-list' });

    assert.equal(sandbox.FW.MPMA_VALID, false);
    assert.equal(sandbox.FW.IGNORE_SUBMIT, false);
    assert.equal(submitEnabled, true);
    assert.equal(classes.has('has-error has-danger'), true);
    assert.match(dialogs[0], /Unable to retrieve asset information for XCP!/);
});

test('dispenser prices remove every grouping comma before parsing', () => {
    let call;
    const values = {
        destination: 'destination',
        source: 'source',
        name: 'ASSET',
        'escrow-amount': '1',
        'give-amount': '1',
        'fee-amount': '0.00001',
        'btc-amount': '1,234,567.89'
    };
    const sandbox = {
        FW: { WALLET_NETWORK: 1 },
        $() { return { serializeArray() { return []; } }; },
        array2Object() { return values; },
        getSatoshis() { return 1; },
        createDispenser(...args) { call = args; },
        cpDispenser(...args) { call = args; }
    };
    const generateTransaction = loadFunction('html/dispensers/dispenser.html', 'generateTransaction', sandbox);
    generateTransaction(null, false);
    assert.equal(call[6], 123456789);
    assert.doesNotMatch(sourceFor('html/fields/expires.html'), /replace\(','\s*,\s*''\)/);
});

test('Counterparty uint64 quantities decode as exact decimal strings', () => {
    const prefix = Buffer.from('CNTRPRTY').toString('hex');
    const payload = prefix + '00000000' + '0000000000000001' + 'ffffffffffffffff';
    const sandbox = {
        console: { log() {} },
        xcp_rc4() { return payload; },
        ascii2hex(value) { return Buffer.from(value).toString('hex'); },
        getSourceAddress(network, input, callback) { callback('source'); },
        getAssetName() { return 'XCP'; },
        hex2address() { return 'destination'; },
        hex2ascii() { return ''; },
        numeral() { return { format() { return '0.00000000'; } }; }
    };
    vm.runInNewContext(sourceFor('js/BTNS-Decoder/xcp.js'), sandbox);
    let decoded;
    sandbox.decodeXCPTransaction('mainnet', {
        vin: [{ txid: 'txid' }],
        vout: [{
            n: 0,
            value: 0,
            scriptPubKey: { type: 'nulldata', hex: '6a00', address: 'destination' }
        }]
    }, value => { decoded = value; });
    assert.equal(decoded.quantity, '18446744073709551615');
    assert.doesNotMatch(
        sourceFor('js/BTNS-Decoder/xcp.js'),
        /(?:quantity|give_quantity|get_quantity|escrow_quantity|mainchainrate|quantity_per_unit)\s*=\s*parseInt\(msg\.substring/
    );
});

test('second MPMA send retries only missing-transaction errors and handles max tries', () => {
    let attempts = 0;
    const statuses = [];
    const errors = [];
    const sandbox = {
        FW: { BROADCAST_LOCK: true },
        updateTransactionStatus(status, message) { statuses.push([status, message]); },
        createMultiSend(...args) {
            attempts++;
            const callback = args[args.length - 1];
            if(attempts === 1){
                callback({ error: { data: { message: 'No such mempool or blockchain transaction' } } });
            } else {
                callback({ result: 'unsigned' });
            }
        },
        signP2SHTransaction(network, source, destination, tx, callback) { callback('signed'); },
        broadcastTransaction(network, tx, callback) { callback('txid'); },
        setTimeout(callback) { callback(); },
        cbError(object, message) { errors.push({ object, message }); }
    };
    const secondSend = loadFunction('js/freewallet-desktop.js', 'cpMultiSecondSend', sandbox);
    let maxSafe = true;
    try {
        secondSend('mainnet', 'source', [], [], [], [], [], 1000, 'pretx', 11);
    } catch(error) {
        maxSafe = false;
    }
    const maxObject = errors.length ? errors[0].object : undefined;
    errors.length = 0;
    statuses.length = 0;

    secondSend('mainnet', 'source', ['destination'], [], [], ['XCP'], ['1'], 1000, 'pretx', 1);
    const retryAttempts = attempts;
    const retrySucceeded = statuses.at(-1)[0] === 'success';
    const retryErrors = errors.length;

    if(retryAttempts === 2){
        sandbox.createMultiSend = function(...args) {
            attempts++;
            args[args.length - 1]({ error: { data: { message: 'A different compose error' } } });
        };
        secondSend('mainnet', 'source', [], [], [], [], [], 1000, 'pretx', 11);
        secondSend('mainnet', 'source', [], [], [], [], [], 1000, 'pretx', 1);
    }

    assert.deepEqual({
        maxSafe,
        maxObject,
        retryAttempts,
        retrySucceeded,
        retryErrors,
        nonMissingAttempts: attempts,
        nonMissingErrors: errors.length
    }, {
        maxSafe: true,
        maxObject: null,
        retryAttempts: 2,
        retrySucceeded: true,
        retryErrors: 0,
        nonMissingAttempts: 3,
        nonMissingErrors: 2
    });
    assert.match(errors.at(-1).message, /create second transaction/);
});

test('MPMA v2 compose keeps exact query strings and rejects unsafe quantities in the form', () => {
    const helperSandbox = {};
    vm.runInNewContext(sourceFor('js/transaction-helpers.js'), helperSandbox);
    const helpers = helperSandbox.FreewalletTransactionHelpers;
    assert.equal(helpers.mpmaQuantityToProtocol('90071992.54740991', true), '9007199254740991');
    assert.throws(
        () => helpers.mpmaQuantityToProtocol('90071992.54740992', true),
        /maximum safe integer/
    );

    let request;
    const composeSandbox = {
        cpRequest(network, data) { request = { network, data }; }
    };
    const createMultiSend = loadFunction('js/freewallet-desktop.js', 'createMultiSend', composeSandbox);
    createMultiSend(
        'testnet',
        'source',
        ['dest1', 'dest2'],
        [],
        false,
        ['XCP', 'TOKEN'],
        ['1', '9007199254740991'],
        1000,
        null
    );
    assert.deepEqual(JSON.parse(JSON.stringify(request)), {
        network: 'testnet',
        data: {
            type: 'GET',
            endpoint: '/v2/addresses/source/compose/mpma?verbose=1',
            params: {
                destinations: 'dest1,dest2',
                assets: 'XCP,TOKEN',
                quantities: '1,9007199254740991',
                memos_are_hex: false,
                exact_fee: 1000
            },
            jsonrpc: '2.0',
            id: 0
        }
    });
    assert.match(
        sourceFor('html/fields/send-list.html'),
        /mpmaQuantityToProtocol\(row\.quantity, info\.divisible\)/
    );
    assert.doesNotMatch(request.data.params.quantities, /[.eE\s]/);
});

test('second MPMA send reports null and sparse compose failures without throwing', () => {
    const failures = [null, { error: { message: 'compose rejected' } }];
    const errors = [];
    const sandbox = {
        FW: {},
        updateTransactionStatus() {},
        createMultiSend(...args) { args.at(-1)(failures.shift()); },
        cbError(object, message) { errors.push({ object, message }); }
    };
    const secondSend = loadFunction('js/freewallet-desktop.js', 'cpMultiSecondSend', sandbox);
    assert.doesNotThrow(() => {
        secondSend('mainnet', 'source', [], [], [], [], [], 1000, 'pretx', 1);
        secondSend('mainnet', 'source', [], [], [], [], [], 1000, 'pretx', 1);
    });
    assert.equal(errors.length, 2);
    assert.equal(errors[0].object, null);
    assert.match(errors[1].message, /create second transaction/);
});

test('bitcore reload guard clears the shared-global marker before a second bundle load', () => {
    const context = vm.createContext({});
    vm.runInContext('global = this;', context);
    const bitcoreSource = sourceFor('js/bitcore-lib.min.js');
    const messageSource = sourceFor('js/bitcore-message.min.js');
    const loadBundles = () => {
        vm.runInContext(bitcoreSource, context);
        vm.runInContext(messageSource, context);
        vm.runInContext("this.bc = require('bitcore-lib');", context);
    };

    loadBundles();
    assert.throws(loadBundles, /More than one instance of bitcore-lib found/);

    const indexSource = sourceFor('index.html');
    const guardMatch = indexSource.match(
        /<script type="text\/javascript">\s*(if\(typeof global[\s\S]*?_bitcore[\s\S]*?)<\/script>/
    );
    assert.ok(guardMatch, 'index must clear bitcore shared-global state before loading bitcore-lib');
    vm.runInContext(guardMatch[1], context);
    assert.doesNotThrow(loadBundles);
    assert.equal(context.bc.version, 'v0.13.19');
});

test('URI callback message signing uses the selected network name', () => {
    const calls = [];
    const sandbox = {
        console: { log() {} },
        FW: {
            WALLET_NETWORK: 2,
            WALLET_ADDRESS: 'test-address',
            URI_DIALOG_ACTIVE: false,
            URI_PENDING: null
        },
        CWBitcore: { isValidAddress() { return false; } },
        FWTaproot: { isTaprootAddress() { return false; } },
        dialogCheckLocked() { return false; },
        beginURIAction() { return true; },
        getUrlHostname() { return ''; },
        getPrivateKey(network, address) { calls.push(['key', network, address]); return 'available'; },
        signMessage(network, address, message) { calls.push(['sign', network, address, message]); return 'signature'; },
        dialogConfirmCallback() { calls.push(['confirm']); },
        finishURIAction() {},
        dialogMessage() {}
    };
    const processURIData = loadFunction('js/freewallet-desktop.js', 'processURIData', sandbox);
    processURIData('freewallet:?action=sign&callback=x&message=hello');
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
        ['key', 'testnet', 'test-address'],
        ['sign', 'testnet', 'test-address', 'hello'],
        ['confirm']
    ]);
});

test('compose requests include the wallet public key needed by multisig encoding', () => {
    const calls = [];
    const sandbox = {
        FW: {
            WALLET_NETWORK: 2,
            UNCONFIRMED_UTXOS: false,
            DUST_SIZE_REGULAR: 0,
            DUST_SIZE_MULTISIG: 0
        },
        getPublicKey(network, address) {
            calls.push([network, address]);
            return '02' + '11'.repeat(32);
        }
    };
    const setAdvancedCreateParams = loadFunction(
        'js/freewallet-desktop.js',
        'setAdvancedCreateParams',
        sandbox
    );
    const source = 'tb1ptestsource';
    const request = setAdvancedCreateParams({
        type: 'GET',
        endpoint: '/v2/addresses/' + source + '/compose/mpma?verbose=1',
        params: { destinations: 'dest1,dest2' }
    });

    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['testnet', source]]);
    assert.equal(request.params.multisig_pubkey, '02' + '11'.repeat(32));
});

test('numeric token names remain local and preserve typed A-names', () => {
    const requested = [];
    const tokenField = {
        current: 'A2019466855395247600',
        val(value) {
            if(arguments.length){ this.current = value; return this; }
            return this.current;
        }
    };
    const sandbox = {
        name: 'last_updated',
        FW: { EXPLORER_API: '/explorer', WALLET_ADDRESS: 'source', WALLET_ADDRESSES: [] },
        $(target) {
            if(target === tokenField) return tokenField;
            if(target === '#token-type') return { val() { return 'Numeric'; } };
            throw new Error('Unexpected selector: ' + target);
        },
        updateTransactionSize() {},
        dialogMessage() {},
        escapeHtml(value) { return value; }
    };
    sandbox.$.getJSON = function(url, callback) {
        requested.push(url);
        callback({ error: true });
    };
    const body = callbackBodyAfter(
        'html/issuance/token.html',
        "$('#token-name').change(function(e)"
    );
    vm.runInNewContext('handler = function(e)' + body, sandbox);
    sandbox.handler.call(tokenField, {});

    assert.equal(tokenField.current, 'A2019466855395247600');
    assert.equal(requested[0], '/explorer/api/asset/A2019466855395247600');
    assert.equal(sandbox.name, 'last_updated');
    assert.match(sourceFor('js/freewallet-desktop.js'), /for\(var name in FW\.EXCHANGE_MARKETS\)/);
});

test('Taproot message signing is refused by the form and URI callback path', () => {
    const statuses = [];
    const values = {};
    let signCalls = 0;
    const form = {
        serializeArray() {
            return [
                { name: 'source', value: 'tb1ptaproot' },
                { name: 'message', value: 'hello' }
            ];
        }
    };
    const formSandbox = {
        console: { log() {} },
        FW: { WALLET_NETWORK: 2 },
        FWTaproot: { isTaprootAddress(address) { return address === 'tb1ptaproot'; } },
        $(target) {
            if(target === form) return form;
            return {
                closest() { return this; },
                addClass() { return this; },
                val(value) { if(arguments.length) values[target] = value; return values[target]; }
            };
        },
        updateTransactionStatus(status, message) { statuses.push([status, message]); },
        dialogMessage() {},
        errorListMessage(errors) { return errors.join(' '); },
        signMessage() { signCalls++; return 'legacy-signature'; }
    };
    const body = callbackBodyAfter(
        'html/sign/message.html',
        "$('#sign-message-form').validator().on('submit', function(e)"
    );
    vm.runInNewContext('handler = function(e)' + body, formSandbox);
    formSandbox.handler.call(form, { preventDefault() {} });

    assert.equal(signCalls, 0);
    assert.equal(values['#signed-message'], '');
    assert.deepEqual(JSON.parse(JSON.stringify(statuses.at(-1))), [
        'error',
        'Message signing is not available for Taproot addresses yet.'
    ]);

    const uriCalls = [];
    const uriSandbox = {
        console: { log() {} },
        FW: {
            WALLET_NETWORK: 2,
            WALLET_ADDRESS: 'tb1ptaproot',
            URI_DIALOG_ACTIVE: false,
            URI_PENDING: null
        },
        CWBitcore: { isValidAddress() { return false; } },
        FWTaproot: { isTaprootAddress(address) { return address === 'tb1ptaproot'; } },
        dialogCheckLocked() { return false; },
        beginURIAction() { return true; },
        finishURIAction() { uriCalls.push(['finish']); },
        getUrlHostname() { return ''; },
        getPrivateKey() { uriCalls.push(['key']); return 'available'; },
        signMessage() { uriCalls.push(['sign']); return 'legacy-signature'; },
        dialogConfirmCallback() { uriCalls.push(['confirm']); },
        dialogMessage(title, message) { uriCalls.push(['message', title, message]); }
    };
    const processURIData = loadFunction('js/freewallet-desktop.js', 'processURIData', uriSandbox);
    processURIData('freewallet:?action=sign&callback=x&message=hello');

    assert.deepEqual(JSON.parse(JSON.stringify(uriCalls)), [
        ['finish'],
        ['message', 'Error', 'Message signing is not available for Taproot addresses yet.']
    ]);
});

test('watch-only fee estimation uses unsigned size and private-key viewing explains the limitation', () => {
    const values = {};
    const statuses = [];
    let signCalls = 0;
    let feeUpdates = 0;
    const sandbox = {
        FW: {
            WALLET_NETWORK: 1,
            WALLET_ADDRESS: 'watch-address',
            WALLET_ADDRESSES: [{ address: 'watch-address', type: 3 }],
            SEND_DESTINATIONS: null,
            TRANSACTION_SIZE_GUARD: { isCurrent() { return true; } },
            IGNORE_SUBMIT: true,
            ADS_DISABLE: false
        },
        beginTransactionSizeUpdate() { return 1; },
        generateTransaction(callback) { callback({ result: 'unsigned-result' }); },
        getRawTransaction() { return 'unsigned-hex'; },
        isHardwareWallet() { return false; },
        bitcoinjs: {
            Transaction: {
                fromHex(value) {
                    assert.equal(value, 'unsigned-hex');
                    return { virtualSize() { return 123; } };
                }
            }
        },
        estimateSigopAdjustedVirtualSize(tx, size) { return size; },
        signTransaction() { signCalls++; },
        updateTransactionStatus(...args) { statuses.push(args); },
        updateMinersFee() { feeUpdates++; },
        $(selector) {
            return {
                val(value) { if(arguments.length) values[selector] = value; return values[selector]; },
                removeClass() { values.submitEnabled = true; return this; }
            };
        }
    };
    const updateTransactionSize = loadFunction('js/freewallet-desktop.js', 'updateTransactionSize', sandbox);
    updateTransactionSize();
    assert.equal(signCalls, 0);
    assert.equal(values['#tx-size'], 323);
    assert.equal(values['#tx-hex'], 'unsigned-hex');
    assert.equal(values.submitEnabled, true);
    assert.equal(sandbox.FW.IGNORE_SUBMIT, false);
    assert.equal(sandbox.FW.ADS_DISABLE, false);
    assert.equal(feeUpdates, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(statuses.at(-1))), ['clear']);

    const messages = [];
    const privateKeySandbox = {
        FW: { WALLET_ADDRESS: 'watch-address' },
        getWalletAddressInfo() { return { type: 3 }; },
        dialogMessage(title, message) { messages.push([title, message]); },
        ss: { getItem() { throw new Error('watch-only check must happen before wallet access'); } }
    };
    const dialogViewPrivateKey = loadFunction(
        'js/freewallet-desktop.js',
        'dialogViewPrivateKey',
        privateKeySandbox
    );
    assert.doesNotThrow(() => dialogViewPrivateKey('watch-address'));
    assert.match(messages[0][0], /Private Key Unavailable/);
    assert.match(messages[0][1], /Watch-only addresses do not have a private key/);
});

test('MPMA fee size matches Bitcoin Core sigop-adjusted vsize', () => {
    const bitcoinSandbox = {};
    vm.runInNewContext(sourceFor('js/bitcoinjs-lib.min.js'), bitcoinSandbox);
    const feeSource = sourceFor('js/freewallet-desktop.js');
    let estimate;
    if(feeSource.includes('function estimateSigopAdjustedVirtualSize(')){
        const sandbox = { bitcoinjs: bitcoinSandbox.bitcoinjs };
        loadFunction('js/freewallet-desktop.js', 'countScriptSigops', sandbox);
        loadFunction('js/freewallet-desktop.js', 'getTransactionSigopCost', sandbox);
        estimate = loadFunction('js/freewallet-desktop.js', 'estimateSigopAdjustedVirtualSize', sandbox);
    } else {
        estimate = (tx, ordinaryVirtualSize = null) =>
            ordinaryVirtualSize === null ? tx.virtualSize() : ordinaryVirtualSize;
    }

    const fixtures = [
        {
            name: 'legacy testnet4 MPMA',
            file: 'testnet4-mpma-legacy.hex',
            weight: 1680,
            sigopCost: 164,
            adjustedVsize: 820
        },
        {
            name: 'Segwit testnet4 MPMA',
            file: 'testnet4-mpma-segwit.hex',
            weight: 1349,
            sigopCost: 161,
            adjustedVsize: 805
        }
    ];

    fixtures.forEach((fixture) => {
        const hex = fs.readFileSync(path.join(root, 'tests', 'fixtures', fixture.file), 'utf8').trim();
        const tx = bitcoinSandbox.bitcoinjs.Transaction.fromHex(hex);
        const expected = Math.ceil(Math.max(fixture.weight, fixture.sigopCost * 20) / 4);
        const actual = estimate(tx);
        assert.equal(tx.weight(), fixture.weight);
        assert.equal(expected, fixture.adjustedVsize);
        assert.ok(
            Math.abs(actual - expected) <= 2,
            fixture.name + ' estimated ' + actual + ' vB instead of node-adjusted ' + expected +
                ' vB (raw virtual size ' + tx.virtualSize() + ' vB)'
        );

        const unsignedTx = bitcoinSandbox.bitcoinjs.Transaction.fromHex(hex);
        unsignedTx.ins.forEach((input) => {
            input.script = bitcoinSandbox.bitcoinjs.script.compile(vm.runInNewContext('[]', bitcoinSandbox));
            input.witness = vm.runInNewContext('[]', bitcoinSandbox);
        });
        assert.ok(estimate(unsignedTx) >= expected, fixture.name + ' unsigned estimate underpays');
        assert.ok(estimate(unsignedTx) <= expected + (5 * unsignedTx.ins.length));
    });

    const legacyHex = fs.readFileSync(
        path.join(root, 'tests', 'fixtures', 'testnet4-mpma-legacy.hex'),
        'utf8'
    ).trim();
    const legacyTx = bitcoinSandbox.bitcoinjs.Transaction.fromHex(legacyHex);
    assert.equal(estimate(legacyTx, 497), 820, 'MPMA payload allowance must not hide sigop cost');
    assert.equal(estimate(legacyTx, 900), 900, 'larger existing size allowances must be preserved');
});

test('sigop fee adjustment leaves transactions without bare multisig unchanged', () => {
    const bitcoinSandbox = {};
    vm.runInNewContext(sourceFor('js/bitcoinjs-lib.min.js'), bitcoinSandbox);
    const sandbox = { bitcoinjs: bitcoinSandbox.bitcoinjs };
    loadFunction('js/freewallet-desktop.js', 'countScriptSigops', sandbox);
    loadFunction('js/freewallet-desktop.js', 'getTransactionSigopCost', sandbox);
    const estimate = loadFunction(
        'js/freewallet-desktop.js',
        'estimateSigopAdjustedVirtualSize',
        sandbox
    );
    const cases = [
        ['legacy send', 'OP_DUP OP_HASH160 6282af707dbc521502a3bf73cb2618c5260cd1ba OP_EQUALVERIFY OP_CHECKSIG', 225],
        ['Segwit send', 'OP_0 1ba067b873cb8f263ce09a16272a14135e8dca1c', 141],
        ['Taproot send', 'OP_1 cde3191a9a2ed4b25f95d4fd4d8636b64f70d13bb9cbc24ca0a3eaf0b591e39a', 154],
        ['OP_RETURN message', 'OP_RETURN 434e545250525459', 260]
    ];

    cases.forEach(([name, scriptAsm, ordinarySize]) => {
        const tx = {
            ins: [],
            outs: [{ script: bitcoinSandbox.bitcoinjs.script.fromASM(scriptAsm) }],
            virtualSize() { return ordinarySize; }
        };
        assert.equal(estimate(tx), ordinarySize, name + ' fee size changed');
        assert.equal(estimate(tx, ordinarySize + 37), ordinarySize + 37, name + ' allowance changed');
    });
});

test('asset lookups deduplicate in-flight requests and never cache failures', () => {
    const requests = [];
    const sandbox = {
        FW: {
            WALLET_NETWORK: 1,
            NETWORK_INFO: { network_info: { mainnet: { block_height: 100 } } },
            ASSET_INFO: { XCP: { init: true, collapsed: false } },
            ASSET_INFO_REQUESTS: {},
            EXPLORER_API: 'https://explorer.invalid'
        },
        $: {
            getJSON(url, success) {
                const request = {
                    url,
                    success,
                    fail(callback) { this.failure = callback; return this; }
                };
                requests.push(request);
                return request;
            }
        }
    };
    const getAssetInfo = loadFunction('js/freewallet-desktop.js', 'getAssetInfo', sandbox);
    let successes = 0;
    let failures = 0;
    getAssetInfo('XCP', () => { successes++; }, false, () => { failures++; });
    getAssetInfo('XCP', () => { successes++; }, false, () => { failures++; });
    assert.equal(requests.length, 1);
    assert.equal(sandbox.FW.ASSET_INFO.XCP, undefined);

    requests[0].failure({ status: 429 });
    assert.equal(failures, 2);
    assert.equal(successes, 0);
    assert.equal(sandbox.FW.ASSET_INFO.XCP, undefined);
    assert.equal(sandbox.FW.ASSET_INFO_REQUESTS.XCP, undefined);

    getAssetInfo('XCP', () => { successes++; }, false, () => { failures++; });
    assert.equal(requests.length, 2);
    requests[1].success({ asset: 'XCP', divisible: true });
    assert.equal(successes, 1);
    assert.equal(sandbox.FW.ASSET_INFO.XCP.block, 100);

    const amountSandbox = {
        FW: { ASSET_INFO: {} },
        btc_info: { price_usd: 1 },
        Number,
        isFinite,
        numeral() { throw new Error('numeral must not receive a missing estimate'); },
        $(selector) {
            return {
                prop() { return false; },
                val(value) {
                    if(arguments.length) amountSandbox.value = value;
                    return amountSandbox.value;
                }
            };
        }
    };
    const updateSendValue = loadFunction('html/fields/amount.html', 'updateSendValue', amountSandbox);
    assert.doesNotThrow(() => updateSendValue('1'));
    assert.equal(amountSandbox.value, '');
    assert.match(sourceFor('html/fields/token-name-select.html'), /!o\.estimated_value\s*\|\|\s*o\.estimated_value\.btc/);
});

test('description change and supply lock refuse to compose without real asset info', () => {
    for(const [relativePath, formSelector] of [
        ['html/issuance/description.html', '#change-description-form'],
        ['html/issuance/lock.html', '#lock-supply-form']
    ]){
        let composed = 0;
        let callbackCount = 0;
        let requested;
        const statuses = [];
        const values = {
            name: 'TOKEN',
            source: 'source',
            amount: '0',
            description: 'description',
            'fee-amount': '0.00001'
        };
        const sandbox = {
            FW: { WALLET_NETWORK: 1, ASSET_INFO: {} },
            Math,
            $(selector) {
                assert.equal(selector, formSelector);
                return { serializeArray() { return []; } };
            },
            array2Object() { return values; },
            getSatoshis() { return 1000; },
            getAssetInfo(asset, success, force, failure) {
                requested = { asset, force };
                failure({ status: 429 });
            },
            updateTransactionStatus(status, message) { statuses.push([status, message]); },
            createIssuance() { composed++; },
            cpIssuance() { composed++; }
        };
        const generateTransaction = loadFunction(relativePath, 'generateTransaction', sandbox);
        generateTransaction(() => { callbackCount++; }, false);
        assert.deepEqual(requested, { asset: 'TOKEN', force: true });
        assert.equal(composed, 0);
        assert.equal(callbackCount, 1);
        assert.equal(statuses[0][0], 'error');
        assert.match(statuses[0][1], /Unable to load token information/);
    }
});

test('missing fee estimates keep the minimum fee and show a notice', () => {
    const values = {
        '#fee-priority': 'High',
        '#tx-size': '250',
        '#fee-amount': ''
    };
    let notice;
    const sandbox = {
        FW: { NETWORK_INFO: {}, MINIMUM_TX_FEE: 1000 },
        Number,
        lastFeePriority: null,
        numeral(value) {
            assert.equal(Number.isFinite(value), true);
            return { format() { return Number(value).toFixed(8); } };
        },
        displayMinersFeeInfo(message) { notice = message; },
        $(selector) {
            return {
                val(value) {
                    if(arguments.length){ values[selector] = value; return this; }
                    return values[selector];
                },
                change() { return this; }
            };
        }
    };
    const updateMinersFee = loadFunction('html/fields/tx-fee.html', 'updateMinersFee', sandbox);
    assert.doesNotThrow(updateMinersFee);
    assert.equal(values['#fee-amount'], '0.00001000');
    assert.match(notice, /minimum transaction fee/);
});

test('undefined transaction size never reaches numeral formatting', () => {
    const values = {
        '#fee-priority': 'High',
        '#tx-size': undefined,
        '#fee-amount': ''
    };
    const inputs = [];
    const sandbox = {
        FW: {
            NETWORK_INFO: { fee_info: { optimal: 10, low_priority: 2 } },
            MINIMUM_TX_FEE: 1000
        },
        Number,
        lastFeePriority: null,
        numeral(value) {
            inputs.push(value);
            assert.equal(Number.isFinite(value), true);
            return { format() { return Number(value).toFixed(8); } };
        },
        displayMinersFeeInfo() {},
        $(selector) {
            return {
                val(value) {
                    if(arguments.length){ values[selector] = value; return this; }
                    return values[selector];
                },
                change() { return this; }
            };
        }
    };
    const updateMinersFee = loadFunction('html/fields/tx-fee.html', 'updateMinersFee', sandbox);
    assert.doesNotThrow(updateMinersFee);
    assert.deepEqual(inputs, [0.00001]);
});

test('23-address BTC balance traffic is paced, retries 429, and preserves known data', () => {
    let now = 0;
    const timers = [];
    const calls = [];
    const completed = [];
    const attempts = {};
    const schedulerSandbox = {
        FW: { BTC_BALANCE_SCHEDULER: { queue: [], active: false, lastRequest: 0 } },
        Date: { now() { return now; } },
        Math,
        setTimeout(callback, delay) { timers.push({ callback, at: now + delay }); },
        getBTCBalance(address, source, callback) {
            calls.push({ address, source, at: now });
            attempts[address] = (attempts[address] || 0) + 1;
            if(address==='address-5' && attempts[address]===1)
                callback(false, 429);
            else
                callback(1000, 0);
        }
    };
    const requestBTCBalance = loadFunction('js/freewallet-desktop.js', 'requestBTCBalance', schedulerSandbox);
    for(let index=0; index<23; index++)
        requestBTCBalance('address-' + index, balance => { completed.push(balance); });
    while(timers.length){
        timers.sort((a, b) => a.at - b.at);
        const timer = timers.shift();
        now = timer.at;
        timer.callback();
    }
    assert.equal(completed.length, 23);
    assert.equal(calls.length, 24);
    assert.equal(attempts['address-5'], 2);
    assert.equal(calls.every(call => call.source==='blockstream'), true);
    for(let index=1; index<calls.length; index++)
        assert.equal(calls[index].at - calls[index - 1].at >= 400, true);

    const updateSource = sourceFor('js/freewallet-desktop.js').slice(
        sourceFor('js/freewallet-desktop.js').indexOf('function updateBTCBalance('),
        sourceFor('js/freewallet-desktop.js').indexOf('function requestBTCBalance(')
    );
    assert.doesNotMatch(updateSource, /blockcypher/);
    assert.match(updateSource, /requestBTCBalance/);

    const urls = [];
    const serviceSandbox = {
        FW: { WALLET_NETWORK: 1 },
        getEsploraBalance() { return 7; },
        $: {
            getJSON(url, success) {
                urls.push(url);
                success({ chain_stats: {}, mempool_stats: {} });
                return {
                    fail() { return this; },
                    always(callback) { callback(); return this; }
                };
            }
        }
    };
    const getBTCBalance = loadFunction('js/freewallet-desktop.js', 'getBTCBalance', serviceSandbox);
    getBTCBalance('main-address', 'blockstream', () => {});
    serviceSandbox.FW.WALLET_NETWORK = 2;
    getBTCBalance('test-address', 'blockstream', () => {});
    assert.deepEqual(urls, [
        'https://blockstream.info/api/address/main-address',
        'https://blockstream.info/testnet4/api/address/test-address'
    ]);

    const knownBTC = {
        asset: 'BTC',
        quantity: '1.25000000',
        estimated_value: { btc: '1.25000000', usd: '1.00', xcp: '2.00' }
    };
    const known = { address: 'known', lastUpdated: 0, data: [knownBTC] };
    const balanceSandbox = {
        FW: { WALLET_ADDRESS: 'known', WALLET_BALANCES: [known] },
        Date,
        getAddressBalance() { return known; },
        updateBalances(address, page, full, callback, info) { callback(info); },
        updateBTCBalance(address, callback) { callback(false); },
        getAssetPrice() { return { price_usd: 1, price_btc: 1 }; },
        numeral() { return { format() { return '0.00000000'; } }; },
        ls: { setItem() {} },
        updateBalancesList() {},
        updateAddressList() {},
        $() { return { length: 0 }; }
    };
    const updateWalletBalances = loadFunction('js/freewallet-desktop.js', 'updateWalletBalances', balanceSandbox);
    updateWalletBalances('known', true);
    const savedBTC = balanceSandbox.FW.WALLET_BALANCES[0].data.find(item => item.asset==='BTC');
    assert.equal(savedBTC.quantity, '1.25000000');
});

test('watch-only fee fallback uses the minimum and always restores submit state', () => {
    const numeral = require('numeraljs');
    const values = {
        '#fee-priority': 'High',
        '#tx-size': '',
        '#fee-amount': ''
    };
    let notice;
    const feeSandbox = {
        FW: { NETWORK_INFO: {}, MINIMUM_TX_FEE: 1000 },
        numeral,
        Number,
        lastFeePriority: null,
        displayMinersFeeInfo(message) { notice = message; },
        $(selector) {
            return {
                val(value) {
                    if(arguments.length){ values[selector] = value; return this; }
                    return values[selector];
                },
                change() { return this; }
            };
        }
    };
    const updateMinersFee = loadFunction('html/fields/tx-fee.html', 'updateMinersFee', feeSandbox);
    assert.doesNotThrow(updateMinersFee);
    assert.equal(values['#fee-amount'], '0.00001000');
    assert.match(notice, /minimum transaction fee/i);

    feeSandbox.FW.LAST_FEE_INFO = { optimal: 4000, low_priority: 2000 };
    values['#tx-size'] = '500';
    assert.doesNotThrow(updateMinersFee);
    assert.equal(values['#fee-amount'], '0.00002000');
    assert.match(notice, /last known rates/i);

    const sizeValues = {};
    const sizeSandbox = {
        FW: {
            WALLET_NETWORK: 1,
            WALLET_ADDRESS: 'watch-address',
            WALLET_ADDRESSES: [{ address: 'watch-address', type: 3 }],
            SEND_DESTINATIONS: null,
            TRANSACTION_SIZE_GUARD: { isCurrent() { return true; } },
            IGNORE_SUBMIT: true,
            ADS_DISABLE: false
        },
        beginTransactionSizeUpdate() { return 1; },
        generateTransaction(callback) { callback({ result: 'unsigned-result' }); },
        getRawTransaction() { return 'unsigned-hex'; },
        isHardwareWallet() { return false; },
        bitcoinjs: { Transaction: { fromHex() { return { virtualSize() { return 123; } }; } } },
        estimateSigopAdjustedVirtualSize(tx, size) { return size; },
        signTransaction(network, source, destination, rawtx, callback) { callback('signed-hex'); },
        updateTransactionStatus() {},
        updateMinersFee() { throw new Error('fee display failure'); },
        $(selector) {
            return {
                val(value) { if(arguments.length) sizeValues[selector] = value; return sizeValues[selector]; },
                removeClass() { sizeValues.submitEnabled = true; return this; }
            };
        }
    };
    const updateTransactionSize = loadFunction('js/freewallet-desktop.js', 'updateTransactionSize', sizeSandbox);
    assert.throws(updateTransactionSize, /fee display failure/);
    assert.equal(sizeValues['#tx-size'], 323);
    assert.equal(sizeSandbox.FW.IGNORE_SUBMIT, false);
    assert.equal(sizeSandbox.FW.ADS_DISABLE, false);
    assert.equal(sizeValues.submitEnabled, true);
});

test('missing network data keeps fees and orders usable and retries with backoff', () => {
    function each(collection, callback) {
        if(Array.isArray(collection)){
            collection.forEach((value, index) => callback(index, value));
            return;
        }
        Object.keys(collection || {}).forEach(key => callback(key, collection[key]));
    }

    const now = 10000000;
    const cleanupSandbox = {
        FW: {
            NETWORK_INFO: {},
            BTCPAY_QUEUE: {
                mainnet: [{ expire_index: 10 }],
                testnet: [{ expire_index: 20 }]
            },
            BTCPAY_ORDERS: { mainnet: {}, testnet: {} },
            BTCPAY_MATCHES: { mainnet: {}, testnet: {} }
        },
        $: { each },
        ls: {
            getItem() { return String(now); },
            setItem() {}
        },
        Date: { now() { return now; } }
    };
    const cleanupBtcpay = loadFunction('js/freewallet-desktop.js', 'cleanupBtcpay', cleanupSandbox);
    assert.doesNotThrow(cleanupBtcpay);
    assert.equal(cleanupSandbox.FW.BTCPAY_QUEUE.mainnet.length, 1);
    assert.equal(cleanupSandbox.FW.BTCPAY_QUEUE.testnet.length, 1);

    let exactFee;
    const autoSandbox = {
        FW: { NETWORK_INFO: {}, MINIMUM_TX_FEE: 1000, BTCPAY_INFLIGHT: {} },
        ss: { getItem(name) { return name === 'wallet' ? 'wallet-data' : null; } },
        FreeWalletDex: { claimBtcpay() { return true; } },
        getSatoshis() { throw new Error('rate conversion must not run without fee data'); },
        cpBtcpay(network, source, id, fee) { exactFee = fee; }
    };
    const autoBtcpay = loadFunction('js/freewallet-desktop.js', 'autoBtcpay', autoSandbox);
    assert.doesNotThrow(() => autoBtcpay('mainnet', {
        source: 'source',
        tx0_hash: 'tx0',
        tx1_hash: 'tx1'
    }));
    assert.equal(exactFee, 1000);

    const scheduled = [];
    let requests = 0;
    const retrySandbox = {
        FW: { EXPLORER_API: 'https://example.invalid', NETWORK_INFO: {} },
        ls: { getItem() { return 0; }, setItem() {} },
        Date: { now() { return now; } },
        shouldRefreshNetworkInfo() { return true; },
        updateWalletOptions() {},
        clearTimeout() {},
        setTimeout(callback, delay) {
            scheduled.push({ callback, delay });
            return { delay };
        },
        $: {
            getJSON() {
                requests++;
                return { fail(callback) { callback(); } };
            }
        }
    };
    const updateNetworkInfo = loadFunction('js/freewallet-desktop.js', 'updateNetworkInfo', retrySandbox);
    updateNetworkInfo();
    assert.equal(requests, 1);
    assert.equal(scheduled[0].delay, 1000);
    scheduled.shift().callback();
    assert.equal(requests, 2);
    assert.equal(scheduled[0].delay, 2000);

    const settingsSource = sourceFor('html/settings.html');
    assert.match(settingsSource, /btcPrice\s*=\s*btc\s*&&\s*Number\(btc\.price_usd\)/);
    assert.match(settingsSource, /usd\.val\(Number\.isFinite\(btcPrice\)/);
});

test('BTC balance omits USD when its network price is missing', () => {
    const numeral = require('numeraljs');
    let result;
    const sandbox = {
        FW: { WALLET_ADDRESS: 'address', WALLET_BALANCES: [] },
        numeral,
        getAddressBalance() { return {}; },
        getAssetPrice(asset) {
            return asset === 'XCP' ? { price_btc: 0.001 } : false;
        },
        updateBalances(address, network, force, callback) { callback(); },
        updateBTCBalance(address, callback) { callback(100000000); },
        updateBalancesList() {},
        updateAddressList() {},
        ls: { setItem() {} },
        $() { return { length: 0 }; }
    };
    const updateWalletBalances = loadFunction('js/freewallet-desktop.js', 'updateWalletBalances', sandbox);
    assert.doesNotThrow(() => updateWalletBalances('address', true, value => { result = value; }));
    assert.equal(result.data[0].asset, 'BTC');
    assert.equal(result.data[0].estimated_value.usd, '');
});

test('empty token selectors show an empty state and skip asset lookup', () => {
    const source = sourceFor('html/fields/token-name-select.html');
    const guard = source.indexOf('if(!val)');
    const lookup = source.indexOf('getAssetInfo(val, cb)');

    assert.match(source, /<option value="" disabled selected>No tokens available<\/option>/);
    assert.match(source, /if\(!o \|\| !o\.estimated_value \|\| o\.estimated_value\.btc==/);
    assert.notEqual(guard, -1);
    assert.ok(guard < lookup, 'the empty selection must return before getAssetInfo');
});

test('settings reject malformed amounts and restore locked pickers', () => {
    const parseSatoshis = loadFunction('html/settings.html', 'parseSettingSatoshis', {});
    assert.equal(parseSatoshis('0.00000250', false), 250);
    assert.equal(parseSatoshis('.00010000', false), 10000);
    assert.equal(parseSatoshis('546', true), 546);
    assert.equal(parseSatoshis('0.00000546', true), 546);
    assert.equal(parseSatoshis('0.00001000.00000250', false), null);
    assert.equal(parseSatoshis('not-a-number', true), null);

    const source = sourceFor('html/settings.html');
    const networkHandler = source.match(/\$\('#settings-network'\)\.change\(function\(\)\{[\s\S]*?\n    \}\);/)[0];
    const autolockHandler = source.match(/\$\('#wallet-autolock'\)\.change\(function\(\)\{[\s\S]*?\n    \}\);/)[0];
    assert.match(networkHandler, /selectpicker\('val', String\(FW\.WALLET_NETWORK\)\)/);
    assert.match(autolockHandler, /selectpicker\('val', String\(FW\.WALLET_AUTOLOCK\)\)/);
    assert.match(source, /Minimum Fee must be a BTC amount with no more than 8 decimal places/);
    assert.match(source, /Regular dust size must be a BTC amount or a satoshi value/);
    assert.match(source, /Multisig dust size must be a BTC amount or a satoshi value/);
    assert.match(source, /Donation amount must be a BTC amount or a satoshi value/);
    assert.doesNotMatch(source, /parseInt\(val \* 100000000\)/);
});

test('numeric asset names use the full uint64 range and enforce protocol bounds', () => {
    const minimum = 95428956661682177n;
    const maximum = 18446744073709551615n;
    const draws = [minimum - 1n, minimum, maximum];
    const sandbox = {
        BigInt,
        Uint32Array,
        crypto: {
            getRandomValues(words) {
                const value = draws.shift();
                words[0] = Number(value >> 32n);
                words[1] = Number(value & 0xffffffffn);
                return words;
            }
        }
    };
    const generate = loadFunction('html/issuance/token.html', 'generateNumericAssetName', sandbox);
    const isValid = loadFunction('html/issuance/token.html', 'isValidNumericAssetName', sandbox);

    assert.equal(generate(), 'A' + minimum);
    assert.equal(generate(), 'A' + maximum);
    assert.equal(isValid('A' + minimum), true);
    assert.equal(isValid('A' + maximum), true);
    assert.equal(isValid('A' + (minimum - 1n)), false);
    assert.equal(isValid('A18446744073709551616'), false);
    assert.equal(isValid('A1e18'), false);

    for(const file of ['html/issuance/token.html', 'html/issuance/description.html', 'html/send.html'])
        assert.doesNotMatch(sourceFor(file), /Math\.random\(\) \* 9999999999999999999/);
});

test('the market view does not call the depth chart before its partial loads', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '..', 'js', 'freewallet-desktop.js'), 'utf8');
    assert.match(source, /if\(typeof updateMarketDepthChart === 'function'\)\n\s+updateMarketDepthChart\(market, o\);/);
});

function renderTokenVideo(videoUrl) {
    const elements = new Map();
    let draggableDispatches = 0;

    function element(tag) {
        return {
            tag,
            attributes: {},
            children: [],
            htmlValue: '',
            attr(name, value) {
                if(typeof name === 'object'){
                    Object.assign(this.attributes, name);
                } else if(arguments.length > 1){
                    this.attributes[name] = value;
                } else {
                    return this.attributes[name];
                }
                return this;
            },
            addClass(value) { this.attributes.class = value; return this; },
            css(name, value) { this.attributes.style = name + ':' + value; return this; },
            append(child) { this.children.push(child); return this; },
            empty() { this.children = []; this.htmlValue = ''; return this; },
            html(value) { this.htmlValue = value; return this; },
            show() { return this; },
            hide() { return this; },
            text() { return this; },
            parent() { return this; }
        };
    }

    function $(selector, properties) {
        if(arguments.length > 1 && selector === '<video>' && properties &&
                Object.prototype.hasOwnProperty.call(properties, 'draggable')){
            draggableDispatches++;
            throw new Error('jQuery dispatched the draggable property as a plugin method');
        }
        const tag = /^<([a-z]+)>$/i.exec(selector);
        if(tag)
            return element(tag[1].toLowerCase());
        if(!elements.has(selector))
            elements.set(selector, element('div'));
        return elements.get(selector);
    }

    const sandbox = {
        FW: { NFT_DATA: false },
        $,
        getArrayItemByType(items, type) { return items.find(item => item.type === type); },
        safeExplorerUrl(value) { return value; },
        safeMediaUrl(value) { return value; },
        safeHttpUrl(value) { return /^https?:\/\//.test(value) ? value : ''; }
    };
    const showAssetArtwork = loadFunction('js/freewallet-desktop.js', 'showAssetArtwork', sandbox);
    showAssetArtwork({
        images: [],
        audio: [],
        video: [{ type: 'mov', data: videoUrl, name: 'QuickTime token' }],
        description: '',
        html: false
    });
    return {
        draggableDispatches,
        wrapper: elements.get('#video-wrapper')
    };
}

test('QuickTime token sources use Chromium-compatible MP4 MIME type', () => {
    const rendered = renderTokenVideo('https://example.invalid/token.mov');
    const video = rendered.wrapper.children[0];
    const type = video
        ? video.children[0].attributes.type
        : rendered.wrapper.htmlValue.match(/<source type="([^"]+)"/)[1];

    assert.equal(type, 'video/mp4');
});

test('token video construction avoids jQuery draggable props dispatch', () => {
    const rendered = renderTokenVideo('https://example.invalid/token.mov');
    const video = rendered.wrapper.children[0];

    assert.equal(rendered.draggableDispatches, 0);
    assert.equal(video.tag, 'video');
    assert.equal(video.attributes.draggable, false);
    assert.equal(video.children[0].attributes.src, 'https://example.invalid/token.mov');
});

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
    const market = fs.readFileSync(path.join(root, 'html/exchange/market.html'), 'utf8');
    assert.match(market, /market-chart-container'\)\.load\('html\/exchange\/charts\/' \+ chart \+ '\.html', drawLoadedMarketChart\)/);
    const run = (withData, defined) => {
        const drawn = [];
        const sandbox = { FW: { MARKET_NAME: 'XCP/BTC', MARKET_DATA: { 'XCP/BTC': withData ? { chart: [[1, 2]] } : {} } } };
        if (defined) sandbox.updateMarketChart = (name) => drawn.push(name);
        const draw = loadFunction('js/freewallet-desktop.js', 'drawLoadedMarketChart', sandbox);
        draw();
        return drawn;
    };
    assert.deepEqual(run(true, true), ['XCP/BTC']);
    assert.deepEqual(run(false, true), []);
    assert.deepEqual(run(true, false), []);
});

test('change wallet address filters by a type dropdown and counts the listed addresses', () => {
    const html = fs.readFileSync(path.join(root, 'html/address/change.html'), 'utf8');
    assert.doesNotMatch(html, /address-list-type/, 'the seven filter tabs are gone');
    const options = [...html.matchAll(/<option value="(\d+)"[^>]*>([^<]+)<\/option>/g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(options, [['0', 'All address types'], ['1', 'Type: Normal'], ['5', 'Type: Segwit'], ['8', 'Type: Taproot'], ['2', 'Type: Imported'], ['4', 'Type: Hardware'], ['3', 'Type: Watch']]);
    const open = html.indexOf('>', html.indexOf('<script')) + 1;
    const script = html.slice(open, html.lastIndexOf('</script>'));
    const start = script.indexOf('var refreshList = function(){');
    const end = script.indexOf('};', start) + 2;
    const run = (shown, addresses) => {
        let text = '';
        const sandbox = {
            FW: { WALLET_NETWORK: 1, WALLET_ADDRESSES: addresses },
            updateAddressList() {},
            $: (selector) => selector.includes('li.address-list-item') ? { length: shown } : { text(value) { text = value; } }
        };
        vm.runInNewContext(script.slice(start, end) + ' refreshList();', sandbox);
        return text;
    };
    const wallet = [{ network: 1 }, { network: 1 }, { network: 1 }, { network: 2 }];
    assert.equal(run(3, wallet), '3 addresses');
    assert.equal(run(1, wallet), '1 of 3 addresses');
    assert.equal(run(1, [{ network: 1 }]), '1 address');
});

function loadFromSource(source, name, sandbox) {
    const start = source.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, name + ' must exist');
    const open = source.indexOf('{', start);
    let depth = 0, end = open;
    for(; end < source.length; end++){ if(source[end] === '{') depth++; if(source[end] === '}') depth--; if(depth === 0) break; }
    vm.runInNewContext(source.slice(start, end + 1), sandbox);
    return sandbox[name];
}

test('address list search treats typed text literally and Segwit excludes Ledger', () => {
    const run = (source, filter, type) => {
        let html = '';
        const addresses = [
            { network: 1, type: 1, label: 'Address (1)', address: '1Normal' },
            { network: 1, type: 7, label: 'Segwit Address #1', address: 'bc1segwit' },
            { network: 1, type: 5, label: 'Ledger #1', address: '1Ledger' },
            { network: 1, type: 4, label: 'Trezor #1', address: '1Trezor' }
        ];
        const list = { html(value) { html = value; }, find: () => ({ click() {}, dblclick() {}, on() {} }), on() {}, click() {}, dblclick() {}, removeClass() {}, addClass() {}, val() {} };
        const sandbox = {
            FW: { WALLET_ADDRESS: '1Normal', WALLET_NETWORK: 1, WALLET_ADDRESS_TYPE: type, WALLET_ADDRESSES: addresses },
            $: Object.assign((selector) => selector === '.address-list-search' ? { val: () => filter } : list, { debounce: (ms, fn) => fn }),
            highlightEscapedText: (value) => value,
            escapeHtml: (value) => String(value),
            escapeHtmlAttribute: (value) => String(value),
            getAddressBalance: () => null,
            numeral: () => ({ format: () => '0' })
        };
        loadFromSource(source, 'updateAddressList', sandbox)();
        return html;
    };
    const current = sourceFor('js/freewallet-desktop.js');
    const escapeStart = current.indexOf('re          = new RegExp(filter.replace(');
    assert.notEqual(escapeStart, -1, 'current source escapes the search text');
    const escapeEnd = current.indexOf("'i')", escapeStart) + 4;
    const previous = current.slice(0, escapeStart) + "re          = new RegExp(filter,'i')" + current.slice(escapeEnd);
    assert.throws(() => run(previous, 'Address (', 0), (error) => error && error.name === 'SyntaxError', 'control: the unescaped search throws on a typed parenthesis');
    assert.match(run(current, 'Address (', 0), /1Normal/);
    const segwit = run(current, '', 5);
    assert.match(segwit, /bc1segwit/);
    assert.doesNotMatch(segwit, /1Ledger/);
    assert.match(run(current, '', 4), /1Ledger/);
});

test('BTC sorts before XCP whichever balance reply arrives first', () => {
    const source = sourceFor('js/freewallet-desktop.js');
    const start = source.indexOf('balanceInfo.data.sort(function(a,b){');
    assert.notEqual(start, -1);
    const open = source.indexOf('{', start);
    let depth = 0, end = open;
    for(; end < source.length; end++){ if(source[end] === '{') depth++; if(source[end] === '}') depth--; if(depth === 0) break; }
    const compare = vm.runInNewContext('(function(a,b)' + source.slice(open, end + 1) + ')');
    const sorted = (list) => list.slice().sort(compare).map((item) => item.asset);
    assert.deepEqual(sorted([{ asset: 'XCP' }, { asset: 'BTC' }, { asset: 'PEPECASH' }]), ['BTC', 'XCP', 'PEPECASH']);
    assert.deepEqual(sorted([{ asset: 'BTC' }, { asset: 'XCP' }, { asset: 'PEPECASH' }]), ['BTC', 'XCP', 'PEPECASH']);
});
