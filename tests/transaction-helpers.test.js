import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const context = { self: {} };
vm.runInNewContext(
    fs.readFileSync(new URL('../js/transaction-helpers.js', import.meta.url), 'utf8'),
    context
);

const {
    normalizeMpmaQuantity,
    mpmaQuantityToProtocol,
    createLatestRequestGuard,
    getIssuanceMetadata
} = context.self.FreewalletTransactionHelpers;

test('normalizes divisible MPMA quantities to eight decimal places', () => {
    assert.equal(normalizeMpmaQuantity('100', true), '100.00000000');
    assert.equal(normalizeMpmaQuantity('1.2', true), '1.20000000');
    assert.equal(normalizeMpmaQuantity('0.00000001', true), '0.00000001');
});

test('converts divisible MPMA quantities to protocol base units', () => {
    assert.equal(mpmaQuantityToProtocol('100', true), 10000000000);
    assert.equal(mpmaQuantityToProtocol('1.2', true), 120000000);
    assert.equal(mpmaQuantityToProtocol('90071992.54740991', true), Number.MAX_SAFE_INTEGER);
    assert.throws(() => mpmaQuantityToProtocol('90071992.54740992', true), /maximum supported value/);
});

test('normalizes indivisible MPMA quantities without scaling', () => {
    assert.equal(normalizeMpmaQuantity('100', false), '100');
    assert.equal(normalizeMpmaQuantity('1.00000000', false), '1');
    assert.throws(() => normalizeMpmaQuantity('1.5', false), /whole number/);
});

test('rejects invalid and over-precision MPMA quantities', () => {
    assert.throws(() => normalizeMpmaQuantity('', true), /valid quantity/);
    assert.throws(() => normalizeMpmaQuantity('-1', true), /valid quantity/);
    assert.throws(() => normalizeMpmaQuantity('1.000000001', true), /eight decimal places/);
});

test('latest request guard rejects responses from older estimates', () => {
    const guard = createLatestRequestGuard();
    const first = guard.next();
    const second = guard.next();

    assert.equal(guard.isCurrent(first), false);
    assert.equal(guard.isCurrent(second), true);
});

test('preserves an issuance description while setting the lock flag', () => {
    const metadata = getIssuanceMetadata({
        lock: true,
        value: 'https://example.invalid/asset.json'
    });

    assert.equal(metadata.lock, true);
    assert.equal(metadata.includeDescription, true);
    assert.equal(metadata.description, 'https://example.invalid/asset.json');
});
