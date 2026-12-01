import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../js/freewallet-desktop.js', import.meta.url), 'utf8');

function loadFunction(name) {
    const start = source.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} must exist`);

    let depth = 0;
    let bodyStarted = false;
    let end = start;
    for (; end < source.length; end++) {
        if (source[end] === '{') {
            depth++;
            bodyStarted = true;
        } else if (source[end] === '}') {
            depth--;
            if (bodyStarted && depth === 0) {
                end++;
                break;
            }
        }
    }

    const context = {};
    vm.runInNewContext(`${source.slice(start, end)}; result = ${name};`, context);
    return context.result;
}

test('Esplora balance includes confirmed and mempool changes', () => {
    const getEsploraBalance = loadFunction('getEsploraBalance');
    const balance = getEsploraBalance({
        chain_stats: {
            funded_txo_sum: 500000,
            spent_txo_sum: 125000
        },
        mempool_stats: {
            funded_txo_sum: 25000,
            spent_txo_sum: 10000
        }
    });

    assert.equal(balance, 390000);
    assert.equal(getEsploraBalance({ confirmed_balance: 390000 }), false);
});

test('broadcast errors surface common server fields and HTTP status', () => {
    const getCpErrorMessage = loadFunction('getCpErrorMessage');

    assert.equal(
        getCpErrorMessage({
            status: 400,
            statusText: 'Bad Request',
            responseJSON: { message: 'Transaction rejected by node' }
        }, 'Broadcast failed'),
        'Transaction rejected by node (HTTP 400 Bad Request)'
    );
    assert.equal(
        getCpErrorMessage({ responseJSON: { errors: [{ error: 'Missing inputs' }] } }, 'Broadcast failed'),
        'Missing inputs'
    );
    assert.equal(
        getCpErrorMessage({ responseJSON: { error: { data: { message: 'Dust output' } } } }, 'Broadcast failed'),
        'Dust output'
    );
    assert.equal(
        getCpErrorMessage({ responseText: 'Node is warming up' }, 'Broadcast failed'),
        'Node is warming up'
    );
});

test('broadcast errors do not expose raw transaction hex', () => {
    const getCpErrorMessage = loadFunction('getCpErrorMessage');
    const rawTransaction = '00'.repeat(300);

    assert.equal(
        getCpErrorMessage({ status: 500, responseText: rawTransaction }, 'Broadcast failed'),
        'Broadcast failed (HTTP 500)'
    );
});

test('testnet fallbacks use Bitcoin testnet4 services', () => {
    assert.doesNotMatch(source, /['"]test3['"]/);
    assert.match(source, /blockstream\.info\/testnet4\/api/);
    assert.match(source, /mempool\.space\/testnet4\/api\/tx/);
    assert.match(source, /sochain\.com\/api\/v3/);
    assert.doesNotMatch(source, /chain\.so\/api\/v2/);
});
