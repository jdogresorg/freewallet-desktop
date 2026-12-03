import assert from 'node:assert/strict';
import test from 'node:test';

await import('../js/dex-utils.js');

const dex = globalThis.FreeWalletDex;

test('divisible integer-looking amounts are scaled to protocol units', () => {
    assert.equal(dex.toProtocolQuantity('1', true), 100000000);
    assert.equal(dex.toProtocolQuantity('1.5', true), 150000000);
    assert.equal(dex.toProtocolQuantity('2', false), 2);
});

test('asset divisibility is cached under requested and canonical names', () => {
    const cache = {};
    assert.equal(dex.cacheAssetDivisibility(cache, 'PARENT.CHILD', {
        asset: 'A123456789',
        asset_longname: 'PARENT.CHILD',
        divisible: false
    }), true);
    assert.equal(cache['PARENT.CHILD'], false);
    assert.equal(cache.A123456789, false);
});

test('explorer data cannot mark BTC or XCP indivisible', () => {
    const cache = { BTC: true, XCP: true };
    assert.equal(dex.cacheAssetDivisibility(cache, 'BTC', { asset: 'BTC', divisible: false }), true);
    assert.equal(cache.BTC, true);
    assert.equal(dex.getMarketFormats('BITCRYSTALS/BTC', { ...cache, BITCRYSTALS: true }).total, '0,0.00000000');
    assert.equal(dex.toProtocolQuantity('0.0001', cache.BTC), 10000);
});

test('market formats wait for both assets and preserve indivisible units', () => {
    assert.equal(dex.getMarketFormats('RAREPEPE/BTC', { BTC: true }), null);
    assert.deepEqual(dex.getMarketFormats('RAREPEPE/BTC', {
        RAREPEPE: false,
        BTC: true
    }), {
        amount: '0,0',
        total: '0,0.00000000',
        price: '0,0.00000000'
    });
});

test('a BTCpay order match can only be claimed once and completion is idempotent', () => {
    const inFlight = {};
    const match = { tx0_hash: 'aaa', tx1_hash: 'bbb' };
    assert.equal(dex.claimBtcpay(inFlight, 'mainnet', match), true);
    assert.equal(dex.claimBtcpay(inFlight, 'mainnet', match), false);
    assert.equal(dex.claimBtcpay(inFlight, 'mainnet', { tx0_hash: 'bbb', tx1_hash: 'aaa' }), false);
    assert.equal(dex.completeBtcpay(inFlight, 'mainnet', match), true);
    assert.equal(dex.completeBtcpay(inFlight, 'mainnet', match), false);
    assert.equal(dex.claimBtcpay(inFlight, 'mainnet', match), true);
});

test('row counts never return NaN and retain a five-row minimum', () => {
    assert.equal(dex.getRowCount(undefined, 110, 31), null);
    assert.equal(dex.getRowCount(100, 110, 31), 5);
    assert.equal(dex.getRowCount(420, 110, 31), 10);
});
