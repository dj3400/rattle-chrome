'use strict';

// Autofill: payment vault (Luhn, masked list, encrypted envelope, CVC never
// stored) and store address profiles (sanitize + CRUD + persistence).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PaymentVault, luhnValid, brandFor } = require('../src/main/payment-vault');
const { Store, sanitizeAutofillProfile } = require('../src/main/store');

function fakeCryptoBox() {
  // Reversible toy "encryption" for tests only.
  return {
    isAvailable: () => true,
    encryptString: (text) => Buffer.from(Buffer.from(String(text), 'utf8').toString('base64').split('').reverse().join(''), 'utf8'),
    decryptString: (buf) => Buffer.from(buf.toString('utf8').split('').reverse().join(''), 'base64').toString('utf8'),
  };
}

function tempVault(box) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payvault-'));
  return new PaymentVault({ filePath: path.join(dir, 'cards.enc'), cryptoBox: box });
}

test('luhn check accepts valid test numbers and rejects invalid ones', () => {
  assert.equal(luhnValid('4111111111111111'), true); // Visa test number
  assert.equal(luhnValid('378282246310005'), true); // Amex test number
  assert.equal(luhnValid('4111111111111112'), false);
  assert.equal(brandFor('4111111111111111'), 'Visa');
  assert.equal(brandFor('5555555555554444'), 'Mastercard');
  assert.equal(brandFor('378282246310005'), 'Amex');
});

test('payment vault stores masked-only listing and fills one picked card', () => {
  const vault = tempVault(fakeCryptoBox());
  vault.load();
  const added = vault.add({
    label: 'My Visa', number: '4111 1111 1111 1111', nameOnCard: 'Ada Lovelace',
    expMonth: 3, expYear: 2031, cvc: '123', // cvc must be ignored entirely
  });
  assert.equal(added.brand, 'Visa');
  assert.equal(added.last4, '1111');
  const listed = vault.list();
  assert.equal(listed.length, 1);
  assert.equal(JSON.stringify(listed).includes('4111111111111111'), false, 'list must never expose the number');
  assert.equal(JSON.stringify(listed).includes('123'), false, 'list must never expose a CVC');
  const fill = vault.fillPayload(added.id);
  assert.equal(fill.number, '4111111111111111');
  assert.equal(fill.expMMYY, '03/31');
  assert.equal(fill.expYYYYMM, '2031-03');
  assert.equal(fill.cvc, undefined);
  assert.equal(fill.csc, undefined);
  // Encrypted at rest with the fake box: raw file must not contain the PAN.
  const raw = fs.readFileSync(vault.filePath, 'utf8');
  assert.equal(raw.includes('4111111111111111'), false);
  const env = JSON.parse(raw);
  assert.equal(env.encrypted, true);
});

test('payment vault rejects Luhn-invalid numbers and bad expiry', () => {
  const vault = tempVault(fakeCryptoBox());
  vault.load();
  assert.throws(() => vault.add({ number: '4111111111111112', expMonth: 1, expYear: 2030 }));
  assert.throws(() => vault.add({ number: '4111111111111111', expMonth: 13, expYear: 2030 }));
  assert.equal(vault.list().length, 0);
});

test('payment vault round-trips through disk and removes cards', () => {
  const first = tempVault(fakeCryptoBox());
  first.load();
  const { id } = first.add({ number: '5555555555554444', expMonth: 12, expYear: 2029 });
  const second = new PaymentVault({ filePath: first.filePath, cryptoBox: fakeCryptoBox() });
  second.load();
  assert.equal(second.list().length, 1);
  assert.equal(second.list()[0].brand, 'Mastercard');
  assert.equal(second.remove(id), true);
  assert.equal(second.list().length, 0);
  assert.equal(second.fillPayload(id), null);
});

test('payment vault falls back to plaintext envelope without encryption, still masked', () => {
  const vault = tempVault(null);
  vault.load();
  vault.add({ number: '4111111111111111', expMonth: 6, expYear: 2030 });
  const env = JSON.parse(fs.readFileSync(vault.filePath, 'utf8'));
  assert.equal(env.encrypted, false);
  assert.equal(vault.isEncrypted(), false);
  assert.equal(JSON.stringify(vault.list()).includes('4111111111111111'), false);
});

test('store autofill profiles: sanitize, CRUD, persistence', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autofill-store-'));
  const file = path.join(dir, 'profile.json');
  const store = new Store(file);
  const profile = store.addAutofillProfile({
    label: '  Home  ', name: 'Ada   Lovelace', street: '12 Analytical Way', city: 'London',
    zip: '12345', email: 'ada@example.com', hacker: '<script>alert(1)</script>', password: 'nope',
  });
  assert.equal(profile.label, 'Home');
  assert.equal(profile.name, 'Ada Lovelace');
  assert.equal(profile.hacker, undefined);
  assert.equal(profile.password, undefined);
  assert.equal(store.listAutofillProfiles().length, 1);
  assert.throws(() => store.addAutofillProfile({ label: 'empty' }));
  assert.equal(sanitizeAutofillProfile({ city: 'OnlyCity' }), null);
  store.saveNow(); // save() is debounced; flush before reloading
  const reloaded = new Store(file);
  assert.equal(reloaded.listAutofillProfiles().length, 1);
  assert.equal(reloaded.listAutofillProfiles()[0].street, '12 Analytical Way');
  assert.equal(reloaded.deleteAutofillProfile(profile.id), true);
  assert.equal(reloaded.listAutofillProfiles().length, 0);
});

test('confirmToQuit dead setting is gone from defaults', () => {
  const { DEFAULT_SETTINGS } = require('../src/main/store');
  assert.equal('confirmToQuit' in DEFAULT_SETTINGS, false);
});
