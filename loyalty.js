/**
 * SAUNz loyalty rules — pure helpers for the local prototype.
 * Mirrors the verified Apps Script rules:
 *  - 14-digit card + Luhn check
 *  - Active / Unissued / Completed / Lost states
 *  - one $7 special per customer, per meal window, per day
 *  - each qualifying $7 special earns 1 punch
 *  - 10 punches = next special free (free meal adds no punch and completes card)
 *  - $7 special is final price for every payment method
 */
import { formatMoney, mealWindowAt } from './pricing.js';

export function normalizeCardNumber(raw) {
  return String(raw ?? '').replace(/\D/g, '');
}

export function luhnValid(digits) {
  if (!/^\d+$/.test(digits)) return false;
  let sum = 0;
  for (let i = digits.length - 1, pos = 0; i >= 0; i--, pos++) {
    let d = Number(digits[i]);
    if (pos % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

export function cleanLastName(raw) {
  const s = String(raw ?? '').replace(/\u2019/g, "'").replace(/\s+/g, ' ').trim();
  if (!/^\p{L}[\p{L} '.\-]{0,39}$/u.test(s)) return '';
  return s;
}

export function getDateKey(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const get = t => parts.find(p => p.type === t)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function getWindow(state, now = new Date()) {
  return mealWindowAt(now, state.mealWindows, state.settings.timeZone || 'America/New_York');
}

export function findCard(state, rawNumber) {
  const n = normalizeCardNumber(rawNumber);
  return (state.cards || []).find(c => c.number === n) || null;
}

export function getCustomer(state, customerId) {
  return (state.customers || []).find(c => c.id === customerId) || null;
}

/**
 * Returns a UI-friendly snapshot for a scanned card.
 * Never throws for a card that exists in a non-usable state.
 */
export function loyaltySnapshot(state, rawNumber, now = new Date()) {
  const number = normalizeCardNumber(rawNumber);
  if (number.length !== 14 || !luhnValid(number)) {
    return { ok: false, code: 'invalid', error: 'Enter the 14-digit card number (check the digits).' };
  }
  const card = findCard(state, number);
  if (!card) return { ok: false, code: 'not_found', error: 'Card not found.' };
  const customer = getCustomer(state, card.customerId);
  const required = state.settings.loyalty?.punchesRequired || 10;
  const punches = Number(card.punchCount) || 0;
  const window = getWindow(state, now);
  const today = getDateKey(now, state.settings.timeZone || 'America/New_York');
  const usedThisWindow = !!(window.open && card.customerId && (state.loyaltyTransactions || []).some(t =>
    t.customerId === card.customerId && t.businessDate === today && t.mealWindow === window.key && t.status === 'completed'
  ));
  const freeMealReady = punches >= required;
  const active = card.status === 'Active';
  const canEarn = active && window.open && !freeMealReady && !usedThisWindow;
  const canRedeemFree = active && window.open && freeMealReady && !usedThisWindow;
  let message = '';
  if (card.status === 'Unissued') message = 'This stock card is not registered yet.';
  else if (card.status === 'Completed') message = 'This card is Completed. The customer needs a new card.';
  else if (card.status === 'Lost') message = 'This card is Lost. Ask a Manager or Admin to replace it.';
  else if (!window.open) message = freeMealReady ? 'FREE meal ready. It can be served during Breakfast, Lunch or Dinner hours.' : 'No $7 special is available right now.';
  else if (freeMealReady && usedThisWindow) message = `FREE meal ready, but this customer already used the ${window.label} special today. Serve it in another meal window.`;
  else if (freeMealReady) message = `FREE meal ready: serve the next $7 ${window.label} special for free.`;
  else if (usedThisWindow) message = `This customer already used the ${window.label} special today.`;
  else message = `Eligible: a $7 ${window.label} special earns 1 punch.`;

  return {
    ok: true, usable: active, card, customer, number, formatted: formatCardNumber(number),
    punches, punchesRequired: required, freeMealReady, window, usedThisWindow,
    canEarn, canRedeemFree, message
  };
}

export function formatCardNumber(n) {
  const s = normalizeCardNumber(n);
  return [s.slice(0, 4), s.slice(4, 8), s.slice(8, 12), s.slice(12, 16)].filter(Boolean).join(' ');
}

/**
 * Registers an Unissued stock card to a new customer.
 * Returns {ok:true,...} or {ok:false,code:'duplicate'|...,error}.
 */
export function registerLoyaltyCard(state, { cardNumber, lastName, phoneLast4, confirmDuplicate = false }, now = new Date(), actor = 'Admin') {
  const number = normalizeCardNumber(cardNumber);
  if (number.length !== 14 || !luhnValid(number)) return { ok: false, error: 'Invalid card number. Check the digits and try again.' };
  const cleanName = cleanLastName(lastName);
  if (!cleanName) return { ok: false, error: 'Enter a valid last name (letters only, up to 40 characters).' };
  const last4 = String(phoneLast4 ?? '').trim();
  if (!/^\d{4}$/.test(last4)) return { ok: false, error: 'Enter exactly 4 digits for the phone number.' };
  const card = findCard(state, number);
  if (!card) return { ok: false, code: 'not_found', error: 'This card number is not in the system.' };
  if (card.status !== 'Unissued') {
    return { ok: false, code: 'not_unissued', error: card.status === 'Active' ? 'This card is already registered to a customer.' : `This card is ${card.status} and cannot be registered.` };
  }

  const wanted = cleanName.toLowerCase();
  const matchIds = new Set((state.customers || []).filter(c => c.lastName.toLowerCase() === wanted && c.phoneLast4 === last4).map(c => c.id));
  const activeMatch = (state.cards || []).find(c => matchIds.has(c.customerId) && c.status === 'Active');
  if (activeMatch && !confirmDuplicate) {
    return { ok: false, code: 'duplicate', canOverride: true, error: `This person already has an Active card (ending ${activeMatch.number.slice(-4)}).`, existing: { cardEnding: activeMatch.number.slice(-4), issuedAt: activeMatch.issuedAt } };
  }

  const maxNum = (state.customers || []).reduce((max, c) => {
    const m = /^C(\d+)$/.exec(c.id);
    return m ? Math.max(max, Number(m[1])) : max;
  }, 0);
  const customerId = 'C' + String(maxNum + 1).padStart(6, '0');
  const timestamp = now.toISOString();
  const customer = { id: customerId, lastName: cleanName, phoneLast4: last4, createdAt: timestamp, createdBy: actor };
  state.customers.push(customer);
  card.customerId = customerId;
  card.status = 'Active';
  card.punchCount = 0;
  card.issuedAt = timestamp;
  card.issuedBy = actor;
  card.completedAt = '';
  card.notes = card.notes || '';
  return { ok: true, customer, card, duplicateOverride: !!activeMatch };
}

function nextTransactionId(state) {
  const max = (state.loyaltyTransactions || []).reduce((m, t) => {
    const mm = /^T(\d+)$/.exec(t.id);
    return mm ? Math.max(m, Number(mm[1])) : m;
  }, 0);
  return 'T' + String(max + 1).padStart(6, '0');
}

function dailyKey(card, date, windowKey) {
  return `${card.customerId}|${date}|${windowKey}`;
}

/**
 * Apply loyalty after a completed+paid order. Idempotent per orderId.
 * order.lines must include a `loyalty` object on the special/free line:
 *   { mode:'earn'|'free', cardNumber, specialId, specialName, mealWindow }
 * Returns {ok:true, applied, ...} or {ok:false,error}.
 */
export function applyLoyaltyForPaidOrder(state, order, now = new Date()) {
  const loyaltyLines = (order.lines || []).filter(l => l.loyalty);
  if (!loyaltyLines.length) return { ok: true, applied: false };
  if (loyaltyLines.length > 1) return { ok: false, error: 'Only one $7 loyalty special can be applied per order.' };
  const line = loyaltyLines[0];
  if ((state.loyaltyTransactions || []).some(t => t.orderId === order.id)) return { ok: true, applied: false, duplicate: true };
  const snap = loyaltySnapshot(state, line.loyalty.cardNumber, now);
  if (!snap.ok) return { ok: false, error: snap.error };
  if (!snap.usable) return { ok: false, error: snap.message };
  if (line.loyalty.mode === 'earn' && !snap.canEarn) return { ok: false, error: snap.message };
  if (line.loyalty.mode === 'free' && !snap.canRedeemFree) return { ok: false, error: snap.message };

  const today = getDateKey(now, state.settings.timeZone || 'America/New_York');
  const w = snap.window;
  const card = snap.card;
  const type = line.loyalty.mode === 'free' ? 'free' : 'special';
  if (type === 'special') card.punchCount = snap.punches + 1;
  else { card.status = 'Completed'; card.completedAt = now.toISOString(); }
  const txn = {
    id: nextTransactionId(state), timestamp: now.toISOString(), businessDate: today, mealWindow: w.key,
    cardNumber: card.number, customerId: card.customerId, type, amountCents: line.unitPriceCents || 0,
    status: 'completed', dailyKey: dailyKey(card, today, w.key), orderId: order.id, orderRef: order.refCode,
    cashier: order.cashier || 'cashier', voidReason: '', voidedBy: '', voidedAt: ''
  };
  state.loyaltyTransactions.push(txn);
  return { ok: true, applied: true, transaction: txn, card };
}

/**
 * Reverse the loyalty effect of a fully refunded order (same-day, full sale only).
 * Mirrors the old void rules:
 *  - voiding a paid special removes one punch (card must still be Active)
 *  - voiding a free meal makes a Completed card Active again; punches are unchanged
 *  - if the card is Completed, the free meal must be refunded before an older special
 *  - a Lost / replaced card is not automatically adjusted
 */
export function voidLoyaltyForOrder(state, order, { by = 'Manager', reason = '', now = new Date() } = {}) {
  const txn = (state.loyaltyTransactions || []).find(t => t.orderId === order.id && t.status === 'completed');
  if (!txn) return { ok: true, applied: false };
  const card = findCard(state, txn.cardNumber);
  if (!card) return { ok: false, error: 'The loyalty card for this order was not found.' };
  if (txn.type === 'special') {
    if (card.status === 'Completed') {
      return { ok: false, error: 'This card is Completed. Refund the free meal on this card first.' };
    }
    if (card.status !== 'Active') {
      return { ok: false, error: `This card is ${card.status}. Its punches cannot be reversed automatically here.` };
    }
    if ((Number(card.punchCount) || 0) < 1) {
      return { ok: false, error: 'The card has no punches to remove. Check the ledger.' };
    }
    card.punchCount = (Number(card.punchCount) || 0) - 1;
  } else if (txn.type === 'free') {
    if (card.status !== 'Completed') {
      return { ok: false, error: `This card is ${card.status}; this free meal cannot be undone here.` };
    }
    card.status = 'Active';
    card.completedAt = '';
  } else {
    return { ok: false, error: 'Unknown loyalty transaction type.' };
  }
  txn.status = 'voided';
  txn.voidReason = String(reason || '').slice(0, 200);
  txn.voidedBy = by;
  txn.voidedAt = now.toISOString();
  return { ok: true, applied: true, transaction: txn, card };
}

/**
 * Replace an Active lost card with an Unissued stock card.
 * The new card inherits the same customerId and punch count, so the
 * one-special-per-customer-per-window daily limit follows the customer.
 * Old backend rule: only an Active old card and an Unissued new card are valid.
 */
export function replaceLostCard(state, { oldCardNumber, newCardNumber, by = 'Manager', now = new Date() } = {}) {
  const oldNumber = normalizeCardNumber(oldCardNumber);
  const newNumber = normalizeCardNumber(newCardNumber);
  if (oldNumber.length !== 14 || !luhnValid(oldNumber)) return { ok: false, error: 'Invalid number for the lost card.' };
  if (newNumber.length !== 14 || !luhnValid(newNumber)) return { ok: false, error: 'Invalid number for the replacement card. Scan it again or check the digits.' };
  if (oldNumber === newNumber) return { ok: false, error: 'The replacement must be a different card.' };
  const oldCard = findCard(state, oldNumber);
  if (!oldCard) return { ok: false, code: 'not_found', error: 'The lost card was not found.' };
  if (oldCard.status !== 'Active') return { ok: false, code: 'not_active', error: `Only an Active card can be replaced (this card is ${oldCard.status}).` };
  const newCard = findCard(state, newNumber);
  if (!newCard) return { ok: false, code: 'new_not_found', error: 'The replacement card number is not in the system.' };
  if (newCard.status !== 'Unissued') return { ok: false, code: 'new_not_unissued', error: `The replacement card is ${newCard.status}. Take a new Unissued card from the stock.` };
  const nowIso = now.toISOString();
  newCard.customerId = oldCard.customerId;
  newCard.status = 'Active';
  newCard.punchCount = Number(oldCard.punchCount) || 0;
  newCard.issuedAt = nowIso;
  newCard.issuedBy = by;
  newCard.completedAt = '';
  newCard.replacedFromCardNumber = oldCard.number;
  oldCard.status = 'Lost';
  oldCard.replacedByCardNumber = newCard.number;
  oldCard.lostAt = nowIso;
  const customer = getCustomer(state, oldCard.customerId);
  return { ok: true, oldCard, newCard, customer };
}
