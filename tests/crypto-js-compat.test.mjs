import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import CryptoJS from 'crypto-js';

const fixtureUrl = new URL('./crypto-js-compat.fixtures.json', import.meta.url);
const fixtures = JSON.parse(await readFile(fixtureUrl, 'utf8'));

for (const fixture of fixtures.cases) {
  test(`CryptoJS ${fixtures.newVersion} decrypts ${fixture.name} ciphertext from ${fixtures.oldVersion}`, () => {
    const decrypted = CryptoJS.AES.decrypt(
      fixture.oldCiphertext,
      fixtures.passphrase
    ).toString(CryptoJS.enc.Utf8);

    assert.equal(decrypted, fixture.plaintext);
  });

  test(`CryptoJS ${fixtures.oldVersion} decrypted ${fixture.name} ciphertext from ${fixtures.newVersion}`, () => {
    const currentDecryption = CryptoJS.AES.decrypt(
      fixture.newCiphertext,
      fixtures.passphrase
    ).toString(CryptoJS.enc.Utf8);

    assert.equal(fixture.oldDecryptionOfNew, fixture.plaintext);
    assert.equal(currentDecryption, fixture.plaintext);
  });
}
