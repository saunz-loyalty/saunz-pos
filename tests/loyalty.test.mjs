import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSeedState } from '../src/seed.js';
import {
  luhnValid, normalizeCardNumber, cleanLastName, loyaltySnapshot, registerLoyaltyCard, applyLoyaltyForPaidOrder,
  voidLoyaltyForOrder, replaceLostCard, getDateKey
} from '../src/loyalty.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(here, '../data');
const fresh = () => buildSeedState({
  menuCsv: fs.readFileSync(path.join(dataDir, 'menu-items.csv'), 'utf8'),
  flavorsCsv: fs.readFileSync(path.join(dataDir, 'flavors.csv'), 'utf8'),
  specialsCsv: fs.readFileSync(path.join(dataDir, 'special-meals.csv'), 'utf8')
});
const lunchNow = new Date('2026-12-21T17:00:00Z'); // 12:00 EST
const dinnerNow = new Date('2026-12-21T22:30:00Z'); // 17:30 EST
const closedNow = new Date('2026-12-21T15:00:00Z'); // 10:00 EST
const ACTIVE = '99990000000012';
const NINE = '99990000000020';
const FREE = '99990000000038';
const COMPLETED = '99990000000046';

const specialLine = (cardNumber, mode, unitPriceCents = mode === 'free' ? 0 : 700) => ({
  kind: 'special', itemId: 'special-lunch', name: '$7 Lunch Special', quantity: 1, unitPriceCents,
  loyalty: { mode, cardNumber, specialId: 'special-lunch', specialName: '$7 Lunch Special', mealWindow: 'lunch' }
});
const order = (id, lines) => ({ id, refCode: '1001', cashier: 'Admin', lines });

test('card number validation and Luhn check', () => {
  assert.equal(normalizeCardNumber('9999 0000 0000 12'), ACTIVE);
  assert.equal(luhnValid(ACTIVE), true);
  assert.equal(luhnValid('99990000000013'), false);
  assert.equal(cleanLastName('  O’Brien  '), "O'Brien");
  assert.equal(cleanLastName('123'), '');
});

test('active card can earn one punch during an open meal window', () => {
  const s = fresh();
  const snap = loyaltySnapshot(s, ACTIVE, lunchNow);
  assert.equal(snap.ok, true);
  assert.equal(snap.usable, true);
  assert.equal(snap.window.key, 'lunch');
  assert.equal(snap.punches, 3);
  assert.equal(snap.canEarn, true);
  assert.equal(snap.canRedeemFree, false);
  assert.equal(snap.usedThisWindow, false);
});

test('free meal becomes redeemable at 10 punches, but not in a window already used today', () => {
  const s = fresh();
  const snap = loyaltySnapshot(s, FREE, lunchNow);
  assert.equal(snap.freeMealReady, true);
  assert.equal(snap.canEarn, false);
  assert.equal(snap.canRedeemFree, true);
  assert.equal(snap.usedThisWindow, false);
  // Create an existing completed transaction in lunch for this customer.
  s.loyaltyTransactions.push({ id: 'T000001', customerId: snap.card.customerId, businessDate: getDateKey(lunchNow, s.settings.timeZone), mealWindow: 'lunch', status: 'completed' });
  const used = loyaltySnapshot(s, FREE, lunchNow);
  assert.equal(used.usedThisWindow, true);
  assert.equal(used.canRedeemFree, false);
  assert.match(used.message, /another meal window/);
});

test('Completed and Lost cards are not usable; closed window blocks sale', () => {
  const s = fresh();
  assert.equal(loyaltySnapshot(s, COMPLETED, lunchNow).usable, false);
  assert.match(loyaltySnapshot(s, COMPLETED, lunchNow).message, /Completed/);
  assert.match(loyaltySnapshot(s, '99990000000053', lunchNow).message, /Lost/);
  assert.equal(loyaltySnapshot(s, ACTIVE, closedNow).window.open, false);
  assert.equal(loyaltySnapshot(s, ACTIVE, closedNow).canEarn, false);
});

test('registration turns Unissued into Active and creates a customer; duplicate requires confirmation', () => {
  const s = fresh();
  const r = registerLoyaltyCard(s, { cardNumber: '99990000000061', lastName: 'New Customer', phoneLast4: '4321' }, lunchNow);
  assert.equal(r.ok, true);
  assert.equal(r.card.status, 'Active');
  assert.equal(r.card.punchCount, 0);
  assert.equal(r.customer.id, 'C000006');
  const dup = registerLoyaltyCard(s, { cardNumber: '99990000000079', lastName: 'new customer', phoneLast4: '4321' }, lunchNow);
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'duplicate');
  assert.equal(s.cards.find(c => c.number === '99990000000079').status, 'Unissued');
  const forced = registerLoyaltyCard(s, { cardNumber: '99990000000079', lastName: 'New Customer', phoneLast4: '4321', confirmDuplicate: true }, lunchNow);
  assert.equal(forced.ok, true);
  assert.equal(forced.duplicateOverride, true);
  assert.notEqual(forced.customer.id, r.customer.id);
});

test('register rejects a non-stock / already active card', () => {
  const s = fresh();
  assert.equal(registerLoyaltyCard(s, { cardNumber: ACTIVE, lastName: 'Someone', phoneLast4: '1234' }, lunchNow).ok, false);
  assert.equal(registerLoyaltyCard(s, { cardNumber: '99990000000061', lastName: '123', phoneLast4: '1234' }, lunchNow).ok, false);
});

test('paid special adds exactly one punch and records a transaction; second same-window sale is blocked', () => {
  const s = fresh();
  const r = applyLoyaltyForPaidOrder(s, order('order-1', [specialLine(NINE, 'earn')]), lunchNow);
  assert.equal(r.ok, true);
  assert.equal(r.applied, true);
  const card = s.cards.find(c => c.number === NINE);
  assert.equal(card.punchCount, 10);
  assert.equal(s.loyaltyTransactions.length, 1);
  assert.equal(s.loyaltyTransactions[0].type, 'special');
  assert.equal(s.loyaltyTransactions[0].amountCents, 700);
  assert.equal(s.loyaltyTransactions[0].orderId, 'order-1');

  const snap = loyaltySnapshot(s, NINE, lunchNow);
  assert.equal(snap.freeMealReady, true);
  assert.equal(snap.usedThisWindow, true);
  assert.equal(snap.canRedeemFree, false);

  const again = applyLoyaltyForPaidOrder(s, order('order-2', [specialLine(NINE, 'earn')]), lunchNow);
  assert.equal(again.ok, false);
  assert.equal(s.cards.find(c => c.number === NINE).punchCount, 10);
  assert.equal(s.loyaltyTransactions.length, 1);

  // Same card, later meal window: the free meal is now available.
  const dinnerSnap = loyaltySnapshot(s, NINE, dinnerNow);
  assert.equal(dinnerSnap.window.key, 'dinner');
  assert.equal(dinnerSnap.usedThisWindow, false);
  assert.equal(dinnerSnap.canRedeemFree, true);
});

test('same order applied twice is idempotent by order id', () => {
  const s = fresh();
  const o = order('order-1', [specialLine(ACTIVE, 'earn')]);
  assert.equal(applyLoyaltyForPaidOrder(s, o, lunchNow).applied, true);
  const second = applyLoyaltyForPaidOrder(s, o, lunchNow);
  assert.equal(second.ok, true);
  assert.equal(second.applied, false);
  assert.equal(s.cards.find(c => c.number === ACTIVE).punchCount, 4);
  assert.equal(s.loyaltyTransactions.length, 1);
});

test('free meal adds no punch, completes card, and later cannot earn or redeem', () => {
  const s = fresh();
  const r = applyLoyaltyForPaidOrder(s, order('order-free', [specialLine(FREE, 'free', 0)]), lunchNow);
  assert.equal(r.ok, true);
  const card = s.cards.find(c => c.number === FREE);
  assert.equal(card.status, 'Completed');
  assert.equal(card.punchCount, 10);
  assert.equal(s.loyaltyTransactions[0].type, 'free');
  assert.equal(s.loyaltyTransactions[0].amountCents, 0);
  assert.equal(loyaltySnapshot(s, FREE, dinnerNow).usable, false);
});

test('free redemption is rejected when not ready or outside window', () => {
  const s = fresh();
  assert.equal(applyLoyaltyForPaidOrder(s, order('bad-1', [specialLine(ACTIVE, 'free', 0)]), lunchNow).ok, false);
  assert.equal(applyLoyaltyForPaidOrder(s, order('bad-2', [specialLine(FREE, 'free', 0)]), closedNow).ok, false);
  assert.equal(s.cards.find(c => c.number === ACTIVE).punchCount, 3);
  assert.equal(s.loyaltyTransactions.length, 0);
});

test('only one loyalty special line is allowed per order (old one-per-meal rule)', () => {
  const s = fresh();
  const twoLines = [specialLine(ACTIVE, 'earn'), specialLine(ACTIVE, 'earn')];
  const r = applyLoyaltyForPaidOrder(s, order('bad-multi', twoLines), lunchNow);
  assert.equal(r.ok, false);
  assert.equal(s.cards.find(c => c.number === ACTIVE).punchCount, 3);
});

test('voiding a paid special removes one punch and frees the meal slot again', () => {
  const s = fresh();
  const o = order('order-1', [specialLine(ACTIVE, 'earn')]);
  assert.equal(applyLoyaltyForPaidOrder(s, o, lunchNow).ok, true);
  assert.equal(s.cards.find(c => c.number === ACTIVE).punchCount, 4);
  const r = voidLoyaltyForOrder(s, o, { by: 'Manager', reason: 'Wrong order', now: new Date('2026-12-21T17:10:00Z') });
  assert.equal(r.ok, true);
  assert.equal(r.card.punchCount, 3);
  assert.equal(s.loyaltyTransactions[0].status, 'voided');
  assert.equal(s.loyaltyTransactions[0].voidReason, 'Wrong order');
  const snap = loyaltySnapshot(s, ACTIVE, lunchNow);
  assert.equal(snap.usedThisWindow, false);
  assert.equal(snap.canEarn, true);
});

test('voiding a free meal makes the card Active again, keeps punches and frees the reward', () => {
  const s = fresh();
  const o = order('order-free', [specialLine(FREE, 'free', 0)]);
  assert.equal(applyLoyaltyForPaidOrder(s, o, lunchNow).ok, true);
  assert.equal(s.cards.find(c => c.number === FREE).status, 'Completed');
  const r = voidLoyaltyForOrder(s, o, { by: 'Admin', reason: 'Free meal voided' });
  assert.equal(r.ok, true);
  const card = s.cards.find(c => c.number === FREE);
  assert.equal(card.status, 'Active');
  assert.equal(card.punchCount, 10);
  assert.equal(loyaltySnapshot(s, FREE, lunchNow).canRedeemFree, true);
  assert.equal(s.loyaltyTransactions[0].status, 'voided');
});

test('a special cannot be voided while the card is Completed; void the free meal first', () => {
  const s = fresh();
  const paid = order('paid-ninth', [specialLine(NINE, 'earn')]);
  const free = order('free-at-dinner', [specialLine(NINE, 'free', 0)]);
  assert.equal(applyLoyaltyForPaidOrder(s, paid, lunchNow).ok, true); // goes to 10 punches, active
  assert.equal(applyLoyaltyForPaidOrder(s, free, dinnerNow).ok, true); // completed
  const blocked = voidLoyaltyForOrder(s, paid, { by: 'Manager', reason: 'try old sale' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /free meal/i);
  assert.equal(s.cards.find(c => c.number === NINE).punchCount, 10);
  assert.equal(voidLoyaltyForOrder(s, free, { by: 'Manager', reason: 'refund free meal' }).ok, true);
  assert.equal(s.cards.find(c => c.number === NINE).status, 'Active');
  assert.equal(voidLoyaltyForOrder(s, paid, { by: 'Manager', reason: 'refund paid meal' }).ok, true);
  assert.equal(s.cards.find(c => c.number === NINE).punchCount, 9);
});

test('voiding an order without a loyalty transaction is a no-op', () => {
  const s = fresh();
  const r = voidLoyaltyForOrder(s, order('regular-order', [{ name: 'Cheeseburger', quantity: 1 }]), { by: 'Manager', reason: 'test' });
  assert.deepEqual({ ok: r.ok, applied: r.applied }, { ok: true, applied: false });
});

test('voiding a Lost-card special is blocked rather than corrupting the old card', () => {
  const s = fresh();
  const o = order('order-1', [specialLine(ACTIVE, 'earn')]);
  assert.equal(applyLoyaltyForPaidOrder(s, o, lunchNow).ok, true);
  s.cards.find(c => c.number === ACTIVE).status = 'Lost';
  const r = voidLoyaltyForOrder(s, o, { by: 'Manager', reason: 'test' });
  assert.equal(r.ok, false);
  assert.equal(s.loyaltyTransactions[0].status, 'completed');
});

test('lost card replacement keeps customerId + punches, makes old Lost and new Active, and carries the daily limit', () => {
  const s = fresh();
  const o = order('order-1', [specialLine(NINE, 'earn')]);
  assert.equal(applyLoyaltyForPaidOrder(s, o, lunchNow).ok, true); // NINE now 10 punches, lunch slot used
  const newNumber = '99990000000061';
  const r = replaceLostCard(s, { oldCardNumber: NINE, newCardNumber: newNumber, by: 'Manager', now: lunchNow });
  assert.equal(r.ok, true);
  const oldCard = s.cards.find(c => c.number === NINE);
  const replacement = s.cards.find(c => c.number === newNumber);
  assert.equal(oldCard.status, 'Lost');
  assert.equal(oldCard.replacedByCardNumber, newNumber);
  assert.equal(replacement.status, 'Active');
  assert.equal(replacement.customerId, oldCard.customerId);
  assert.equal(replacement.punchCount, 10);
  assert.equal(replacement.replacedFromCardNumber, NINE);
  assert.equal(loyaltySnapshot(s, NINE, dinnerNow).usable, false);
  const after = loyaltySnapshot(s, newNumber, lunchNow);
  assert.equal(after.usable, true);
  assert.equal(after.punches, 10);
  assert.equal(after.usedThisWindow, true); // same customerId, lunch already used
  assert.equal(after.canRedeemFree, false);
  assert.equal(loyaltySnapshot(s, newNumber, dinnerNow).canRedeemFree, true);
});

test('replacement rejects non-Active old, non-Unissued new, same card, or invalid numbers', () => {
  const s = fresh();
  assert.equal(replaceLostCard(s, { oldCardNumber: COMPLETED, newCardNumber: '99990000000061' }, lunchNow).ok, false);
  assert.equal(replaceLostCard(s, { oldCardNumber: ACTIVE, newCardNumber: NINE }, lunchNow).ok, false);
  assert.equal(replaceLostCard(s, { oldCardNumber: ACTIVE, newCardNumber: ACTIVE }, lunchNow).ok, false);
  assert.equal(replaceLostCard(s, { oldCardNumber: '99990000000013', newCardNumber: '99990000000061' }, lunchNow).ok, false);
  assert.equal(s.cards.find(c => c.number === ACTIVE).status, 'Active');
  assert.equal(s.cards.find(c => c.number === '99990000000061').status, 'Unissued');
});
