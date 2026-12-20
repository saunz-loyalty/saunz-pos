/**
 * Stock card batch helpers (pure) — same numbering rules as the old Apps Script:
 * prefix 4000 + 9 random digits + Luhn check digit = 14 digits.
 * Cards are created Unissued and tagged in `notes` as `batch:<label>` (old stock note format).
 */
import { formatCardNumber } from './loyalty.js';

export const CARD_BATCH_PREFIX = '4000';
export const CARD_BATCH_MAX = 500;
export const CARD_BATCH_LABEL_RE = /^[A-Za-z0-9_-]{2,20}$/;

export function luhnCheckDigit(payload) {
  const digits = String(payload);
  if (!/^\d+$/.test(digits)) throw new Error('Luhn payload must be digits');
  let sum = 0;
  for (let i = digits.length - 1, pos = 0; i >= 0; i--, pos++) {
    let d = Number(digits[i]);
    if (pos % 2 === 0) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return (10 - (sum % 10)) % 10;
}

function secureRandomDigit() {
  const buf = new Uint32Array(1);
  if (!globalThis.crypto?.getRandomValues) return Math.floor(Math.random() * 10);
  globalThis.crypto.getRandomValues(buf);
  return Math.floor((buf[0] / 0x100000000) * 10);
}

export function batchLabelFromNotes(notes) {
  const m = /^batch:([A-Za-z0-9_-]{2,20})$/.exec(String(notes || '').trim());
  return m ? m[1] : null;
}

/** Group cards by `batch:<label>` notes and count statuses (old stock summary shape). */
export function batchSummaries(cards) {
  const map = new Map();
  for (const card of cards || []) {
    const label = batchLabelFromNotes(card.notes);
    if (!label) continue;
    if (!map.has(label)) map.set(label, { label, total: 0, unissued: 0, active: 0, completed: 0, lost: 0, cards: [] });
    const b = map.get(label);
    b.total++;
    b.cards.push(card);
    const st = String(card.status || '').toLowerCase();
    if (st in b) b[st]++;
  }
  return [...map.values()].sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}

/** Cards from a batch that are still available for printing/handing out. */
export function unissuedCardsForBatch(cards, label) {
  return (cards || []).filter(c => c.notes === `batch:${label}` && c.status === 'Unissued');
}

export function generateCardBatch(state, { label, count, by = 'Admin', randomDigit = secureRandomDigit } = {}) {
  const lab = String(label ?? '').trim();
  const n = Number(count);
  if (!CARD_BATCH_LABEL_RE.test(lab)) return { ok: false, error: 'The batch name must be 2 to 20 letters, numbers, - or _ (no spaces).' };
  if (!Number.isInteger(n) || n < 1 || n > CARD_BATCH_MAX) return { ok: false, error: `Choose a number of cards from 1 to ${CARD_BATCH_MAX}.` };
  const existing = new Set((state.cards || []).map(c => c.number));
  if ((state.cards || []).some(c => c.notes === `batch:${lab}`)) return { ok: false, error: 'A batch with this name already exists. Choose another name.' };
  const numbers = [];
  const cards = [];
  const tag = `batch:${lab}`;
  for (let i = 0; i < n; i++) {
    let num = '';
    let tries = 0;
    do {
      if (++tries > 100) return { ok: false, error: 'Could not generate a unique card number. Try again.' };
      let payload = CARD_BATCH_PREFIX;
      for (let j = 0; j < 9; j++) payload += String(Number(randomDigit()) % 10);
      num = payload + luhnCheckDigit(payload);
    } while (existing.has(num));
    existing.add(num);
    const card = {
      number: num, customerId: '', status: 'Unissued', punchCount: 0,
      issuedAt: '', issuedBy: '', completedAt: '',
      replacedFromCardNumber: '', replacedByCardNumber: '', notes: tag
    };
    cards.push(card);
    numbers.push({ number: num, formatted: formatCardNumber(num), status: 'Unissued' });
  }
  state.cards.push(...cards);
  return { ok: true, label: lab, count: n, numbers, cards, by };
}
