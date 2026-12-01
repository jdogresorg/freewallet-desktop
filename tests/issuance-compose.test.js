import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadCreateIssuance(){
    const helperContext = { self: {} };
    vm.runInNewContext(
        fs.readFileSync(new URL('../js/transaction-helpers.js', import.meta.url), 'utf8'),
        helperContext
    );

    const source = fs.readFileSync(new URL('../js/freewallet-desktop.js', import.meta.url), 'utf8');
    const start = source.indexOf('function createIssuance(');
    const end = source.indexOf('// Handle creating fairmint transaction', start);
    const requests = [];
    const context = {
        FreewalletTransactionHelpers: helperContext.self.FreewalletTransactionHelpers,
        // Standard encoding leaves compose params unchanged
        setDataEncodingParams: function(){},
        cpRequest: function(network, data, callback){
            requests.push({ network, data });
            callback({ result: 'unsigned' });
        }
    };
    vm.runInNewContext(source.slice(start, end), context);
    return { createIssuance: context.createIssuance, requests };
}

test('lock issuance composes with the existing description', () => {
    const { createIssuance, requests } = loadCreateIssuance();
    let response;

    createIssuance(
        'mainnet',
        'source',
        'ASSET',
        0,
        true,
        { lock: true, value: 'https://example.invalid/asset.json' },
        null,
        1000,
        false,
        value => { response = value; }
    );

    assert.equal(requests.length, 1);
    assert.equal(requests[0].data.params.lock, true);
    assert.equal(requests[0].data.params.description, 'https://example.invalid/asset.json');
    assert.equal(response.result, 'unsigned');
});

test('ordinary issuance still omits a null description', () => {
    const { createIssuance, requests } = loadCreateIssuance();

    createIssuance('mainnet', 'source', 'ASSET', 1, true, null, null, 1000, false);

    assert.equal(requests[0].data.params.lock, false);
    assert.equal('description' in requests[0].data.params, false);
});
