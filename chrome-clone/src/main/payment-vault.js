'use strict';

// Payment-card vault for Rattle Chrome autofill.
//
// Mirrors password-vault.js: pure Node, encryption delegated to an injected
// cryptoBox (Electron safeStorage in the app), file envelope
// { v, encrypted, data } where data is base64 of the encrypted (or, when
// safeStorage is unavailable, plaintext UTF-8) JSON entries array.
//
// Security rules (matching Chrome's model):
// - The full card number exists only inside the encrypted file and, briefly,
//   in main-process memory when the user explicitly picks a card to fill.
// - list() NEVER returns the number — only brand + last4 + expiry + label.
// - CVC/CVV is never accepted, stored, returned, or filled. Chrome likewise
//   leaves the CVC field for the user to type at fill time.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function luhnValid(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
  }
  return digits.length > 0 && sum % 10 === 0;
}

function brandFor(digits) {
  if (/^4/.test(digits)) return 'Visa';
  if (/^(5[1-5]|2[2-7])/.test(digits)) return 'Mastercard';
  if (/^3[47]/.test(digits)) return 'Amex';
  if (/^6/.test(digits)) return 'Discover';
  return 'Card';
}

function sanitizeCard(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const number = String(raw.number || '').replace(/[\s-]/g, '');
  if (!/^\d{13,19}$/.test(number) || !luhnValid(number)) return null;
  const expMonth = Number(raw.expMonth);
  const expYear = Number(raw.expYear);
  if (!Number.isInteger(expMonth) || expMonth < 1 || expMonth > 12) return null;
  if (!Number.isInteger(expYear) || expYear < 2000 || expYear > 2099) return null;
  const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `card-${crypto.randomUUID()}`,
    label: text(raw.label, 60) || `${brandFor(number)} •••• ${number.slice(-4)}`,
    number,
    nameOnCard: text(raw.nameOnCard, 80),
    expMonth,
    expYear,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
  };
}

class PaymentVault {
  constructor({ filePath, cryptoBox } = {}) {
    if (!filePath) throw new Error('PaymentVault requires a filePath');
    this.filePath = filePath;
    this.cryptoBox = cryptoBox || null;
    this.entries = [];
    this._encrypted = false;
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const raw = Buffer.from(String(parsed.data || ''), 'base64');
      let text;
      if (parsed.encrypted) {
        if (!this.cryptoBox || !this.cryptoBox.isAvailable()) throw new Error('encryption unavailable');
        text = this.cryptoBox.decryptString(raw);
        this._encrypted = true;
      } else {
        text = raw.toString('utf8');
        this._encrypted = false;
      }
      const list = JSON.parse(text);
      this.entries = (Array.isArray(list) ? list : []).map(sanitizeCard).filter(Boolean);
    } catch {
      this.entries = [];
      this._encrypted = false;
    }
    return this.entries.length;
  }

  isEncrypted() {
    return this._encrypted;
  }

  _save() {
    const plain = JSON.stringify(this.entries);
    let envelope;
    if (this.cryptoBox && this.cryptoBox.isAvailable()) {
      envelope = { v: 1, encrypted: true, data: this.cryptoBox.encryptString(plain).toString('base64') };
      this._encrypted = true;
    } else {
      envelope = { v: 1, encrypted: false, data: Buffer.from(plain, 'utf8').toString('base64') };
      this._encrypted = false;
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(envelope));
    fs.renameSync(tmp, this.filePath);
  }

  // Masked view for UI/settings: never includes the number.
  list() {
    return this.entries.map((e) => ({
      id: e.id,
      label: e.label,
      brand: brandFor(e.number),
      last4: e.number.slice(-4),
      nameOnCard: e.nameOnCard,
      expMonth: e.expMonth,
      expYear: e.expYear,
      createdAt: e.createdAt,
    }));
  }

  add(input) {
    const card = sanitizeCard(input);
    if (!card) throw new Error('Invalid card (number must pass a Luhn check; expiry must be MM/YYYY)');
    this.entries.push(card);
    this._save();
    return this.list().find((c) => c.id === card.id);
  }

  remove(id) {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== id);
    if (this.entries.length !== before) this._save();
    return this.entries.length !== before;
  }

  // Full fill payload for ONE user-selected card. Returns null when missing.
  // The CVC is deliberately never part of the payload.
  fillPayload(id) {
    const e = this.entries.find((c) => c.id === id);
    if (!e) return null;
    return {
      number: e.number,
      nameOnCard: e.nameOnCard,
      expMonth: e.expMonth,
      expYear: e.expYear,
      expMMYY: `${String(e.expMonth).padStart(2, '0')}/${String(e.expYear).slice(-2)}`,
      expYYYYMM: `${e.expYear}-${String(e.expMonth).padStart(2, '0')}`,
    };
  }
}

module.exports = { PaymentVault, luhnValid, brandFor, sanitizeCard };
