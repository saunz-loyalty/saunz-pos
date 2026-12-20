import test from 'node:test';
import assert from 'node:assert/strict';
import {
  digitsToCents, formatMoney, priceLineUnit, previewTotals, calculateBill,
  resolveTipCents, mealWindowAt, defaultMealWindows
} from '../src/pricing.js';

const cheeseburger = { kind: 'regular', itemId: 'cheeseburger', name: 'Cheeseburger', category: 'Burgers & Combos', cashPriceCents: 600, electronicPriceCents: 626, quantity: 1 };
const special = { kind: 'special', itemId: 'lunch-special', name: '$7 Lunch Special', specialPriceCents: 700, quantity: 1 };

const settings = {
  paymentMethods: {
    cash: { label: 'Cash', tier: 'cash' },
    card: { label: 'Card', tier: 'electronic' },
    zelle: { label: 'Zelle', tier: 'electronic' },
    cashapp: { label: 'Cash App', tier: 'electronic' },
    other: { label: 'Other', tier: 'electronic' }
  },
  tax: {
    enabled: true,
    applyToCash: false,
    taxIncludesServiceCharge: true,
    rates: { standard: { name: 'Sales tax', ratePercent: 7 } },
    categoryTaxClass: { 'Burgers & Combos': 'standard', 'Breakfast': 'standard' }
  }
};

test('money parsing and formatting', () => {
  assert.equal(digitsToCents('$6.26'), 626);
  assert.equal(digitsToCents('0.50'), 50);
  assert.equal(formatMoney(626), '$6.26');
  assert.equal(formatMoney(0), '$0.00');
});

test('cash vs electronic price and service charge', () => {
  const cash = priceLineUnit(cheeseburger, 'cash');
  assert.deepEqual(cash, { unitPriceCents: 600, baseUnitCents: 600, serviceChargeUnitCents: 0 });
  const card = priceLineUnit(cheeseburger, 'electronic');
  assert.deepEqual(card, { unitPriceCents: 626, baseUnitCents: 600, serviceChargeUnitCents: 26 });
});

test('missing electronic price is rejected only for electronic payments', () => {
  const wings = { kind: 'regular', name: 'Wings (7)', cashPriceCents: 500, electronicPriceCents: null, quantity: 1 };
  assert.equal(priceLineUnit(wings, 'cash').unitPriceCents, 500);
  assert.throws(() => priceLineUnit(wings, 'electronic'), /Electronic price not set/);
});

test('electronic price includes service charge and then 7% tax on full price', () => {
  const bill = calculateBill({ lines: [cheeseburger], paymentMethod: 'card', settings });
  assert.equal(bill.subtotalCents, 626);
  assert.equal(bill.baseOnlyCents, 600);
  assert.equal(bill.serviceChargeCents, 26);
  assert.equal(bill.taxableCents, 626);
  assert.equal(bill.taxCents, 44); // round(626 * 0.07) = 44
  assert.equal(bill.totalCents, 670);
});

test('cash order is not taxed in current provisional config', () => {
  const bill = calculateBill({ lines: [cheeseburger], paymentMethod: 'cash', settings });
  assert.equal(bill.subtotalCents, 600);
  assert.equal(bill.taxCents, 0);
  assert.equal(bill.totalCents, 600);
});

test('tax base can be configured to exclude the service charge', () => {
  const s = structuredClone(settings);
  s.tax.taxIncludesServiceCharge = false;
  const bill = calculateBill({ lines: [cheeseburger], paymentMethod: 'zelle', settings: s });
  assert.equal(bill.subtotalCents, 626);
  assert.equal(bill.taxCents, 42); // 600 * 7% = 42
  assert.equal(bill.totalCents, 668);
});

test('$7 special is final $7 for every payment method, no tax or service charge', () => {
  for (const method of ['cash', 'card', 'zelle', 'cashapp', 'other']) {
    const bill = calculateBill({ lines: [special], paymentMethod: method, settings });
    assert.equal(bill.subtotalCents, 700, method);
    assert.equal(bill.serviceChargeCents, 0, method);
    assert.equal(bill.taxCents, 0, method);
    assert.equal(bill.totalCents, 700, method);
  }
});

test('tip is added after tax', () => {
  const bill = calculateBill({ lines: [cheeseburger], paymentMethod: 'card', settings, tipCents: resolveTipCents({ kind: 'percent', value: 15 }, 626) });
  assert.equal(bill.taxCents, 44);
  assert.equal(bill.tipCents, 94);
  assert.equal(bill.totalCents, 764);
});

test('manual discount reduces taxable amount before tax', () => {
  const bill = calculateBill({ lines: [cheeseburger], paymentMethod: 'card', settings, manualDiscountCents: 100 });
  assert.equal(bill.subtotalCents, 626);
  assert.equal(bill.manualDiscountCents, 100);
  assert.equal(bill.taxableCents, 526);
  assert.equal(bill.taxCents, 37); // 526*0.07=36.82 -> 37
  assert.equal(bill.totalCents, 563);
});

test('preview shows both totals before payment method selection', () => {
  const p = previewTotals([cheeseburger, { ...cheeseburger, quantity: 2 }]);
  assert.equal(p.cashCents, 1800);
  assert.equal(p.electronicCents, 1878);
});

test('service does not override an explicitly exempt line', () => {
  const bill = calculateBill({ lines: [{ ...cheeseburger, taxClassId: null }], paymentMethod: 'card', settings });
  assert.equal(bill.taxCents, 0);
  assert.equal(bill.totalCents, 626);
});

test('meal windows: inclusive end minute, gaps closed', () => {
  // Use UTC dates and a fixed America/New_York check around winter (EST = UTC-5).
  const at = iso => mealWindowAt(new Date(iso), defaultMealWindows(), 'America/New_York').key;
  assert.equal(at('2026-12-21T11:59:00Z'), null);      // 06:59 EST
  assert.equal(at('2026-12-21T12:00:00Z'), 'breakfast'); // 07:00 EST
  assert.equal(at('2026-12-21T14:59:00Z'), 'breakfast'); // 09:59 EST
  assert.equal(at('2026-12-21T15:00:00Z'), null);      // 10:00 EST
  assert.equal(at('2026-12-21T16:00:00Z'), 'lunch');   // 11:00 EST
  assert.equal(at('2026-12-21T21:59:00Z'), 'lunch');   // 16:59 EST
  assert.equal(at('2026-12-21T22:00:00Z'), 'dinner');  // 17:00 EST
  assert.equal(at('2026-12-21T23:59:00Z'), 'dinner');  // 18:59 EST
  assert.equal(at('2026-12-22T00:00:00Z'), null);      // 19:00 EST
  assert.equal(mealWindowAt(new Date('2026-12-21T16:00:00Z'), defaultMealWindows(), 'America/New_York').open, true);
  assert.equal(mealWindowAt(new Date('2026-12-21T15:00:00Z'), defaultMealWindows(), 'America/New_York').open, false);
});
