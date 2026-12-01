const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'js', 'freewallet-desktop.js'), 'utf8');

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

test('MPMA support excludes hardware wallet addresses', () => {
    const sandbox = {
        isHardwareWallet(address) {
            return address === 'hardware';
        }
    };
    const isMultiSendSupported = loadFunction('isMultiSendSupported', sandbox);

    assert.equal(isMultiSendSupported('software'), true);
    assert.equal(isMultiSendSupported('hardware'), false);
});

test('the send form validates MPMA hardware sources before confirmation', () => {
    const sendForm = fs.readFileSync(path.join(root, 'html', 'send.html'), 'utf8');

    assert.match(sendForm, /!isMultiSendSupported\(vals\.source\)/);
    assert.match(sendForm, /MPMA sends are not available for hardware wallet addresses\./);
});

test('the MPMA entry point stops hardware transactions before composition', () => {
    let composed = false;
    let callbackValue;
    const sandbox = {
        isMultiSendSupported() { return false; },
        updateTransactionStatus() {},
        dialogMessage() {},
        createMultiSend() { composed = true; }
    };
    const cpMultiSend = loadFunction('cpMultiSend', sandbox);

    cpMultiSend('mainnet', 'hardware', [], [], false, [], [], 1000, value => {
        callbackValue = value;
    });

    assert.equal(composed, false);
    assert.equal(callbackValue, false);
});
