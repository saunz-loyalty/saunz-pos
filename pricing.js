/**
 * SAUNz POS pricing engine — pure functions, no DOM, no storage.
 *
 * Money is always handled in integer cents; the UI converts to/from dollars.
 *
 * Confirmed rules:
 *  - Cash uses the first (cash) price.
 *  - Zelle, Cards, Cash App use the second price, which INCLUDES a non-cash
 *    service charge. For example $6.00 base -> $6.26 electronic.
 *  - The $7 loyalty special is $7.00 final for every payment method:
 *    no tax and no service charge.
 *
 * Configurable / provisional:
 *  - Whether sales tax is calculated on the full electronic price (including
 *    the service charge) or only on the cash/base price.
 *  - Whether cash sales are taxed.
 *  - Tax classes/rates and category defaults.
 *  - Manual discount is subtracted before tax; the exact tax treatment must be
 *    confirmed by the client's accountant before live use.
 */

export const PAYMENT_TIERS = Object.freeze({ cash: 'cash', electronic: 'electronic' });

export function digitsToCents(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Invalid money value');
    return Math.round(value * 100);
  }
  const cleaned = String(value ?? '').replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) throw new TypeError(`Invalid money value: ${value}`);
  return Math.round(Number(cleaned) * 100);
}

export function centsToInput(cents) {
  return (Math.max(0, Math.round(cents)) / 100).toFixed(2);
}

export function formatMoney(cents) {
  const value = Math.round(Number(cents) || 0);
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  return `${sign}$${Math.floor(abs / 100).toLocaleString('en-US')}.${String(abs % 100).padStart(2, '0')}`;
}

/** Resolve the price tier for a payment method. Admin can change this mapping later. */
export function tierForPayment(method, paymentMethods) {
  const config = paymentMethods?.[method];
  if (!config) throw new Error(`Unknown payment method: ${method}`);
  const tier = config.tier;
  if (tier !== PAYMENT_TIERS.cash && tier !== PAYMENT_TIERS.electronic) {
    throw new Error(`Bad price tier for ${method}`);
  }
  return tier;
}

/**
 * Unit price for one menu line.
 * line.kind === 'special' is always its own fixed final price for all methods.
 * Returns { unitPriceCents, baseUnitCents, serviceChargeUnitCents }.
 */
export function priceLineUnit(line, tier) {
  if (tier !== PAYMENT_TIERS.cash && tier !== PAYMENT_TIERS.electronic) {
    throw new Error(`Unknown price tier: ${tier}`);
  }
  if (line.kind === 'special') {
    const price = line.specialPriceCents;
    if (!Number.isInteger(price) || price < 0) throw new Error('Invalid special price');
    return { unitPriceCents: price, baseUnitCents: price, serviceChargeUnitCents: 0 };
  }

  const cash = line.cashPriceCents;
  const electronic = line.electronicPriceCents;
  if (!Number.isInteger(cash) || cash < 0) throw new Error(`Invalid cash price for ${line.name}`);
  if (tier === PAYMENT_TIERS.cash) {
    return { unitPriceCents: cash, baseUnitCents: cash, serviceChargeUnitCents: 0 };
  }
  if (!Number.isInteger(electronic) || electronic < 0) {
    throw new Error(`Electronic price not set for ${line.name}`);
  }
  if (electronic < cash) throw new Error(`Electronic price is below cash price for ${line.name}`);
  return { unitPriceCents: electronic, baseUnitCents: cash, serviceChargeUnitCents: electronic - cash };
}

/** Add up cash and electronic totals for cart preview before the payment method is chosen. */
export function previewTotals(lines) {
  let cashCents = 0;
  let electronicCents = 0;
  for (const line of lines) {
    const qty = Number(line.quantity) || 0;
    const cash = priceLineUnit(line, 'cash');
    cashCents += cash.unitPriceCents * qty;
    if (line.kind === 'special') {
      electronicCents += cash.unitPriceCents * qty;
    } else if (Number.isInteger(line.electronicPriceCents) && line.electronicPriceCents >= 0) {
      electronicCents += priceLineUnit(line, 'electronic').unitPriceCents * qty;
    } else {
      electronicCents += NaN; // UI should show "price not set"
    }
  }
  return { cashCents, electronicCents };
}

/**
 * Compute a complete bill snapshot.
 *
 * @param {object} input
 * @param {Array} input.lines Cart lines.
 * @param {string} input.paymentMethod key such as cash/card/zelle/cashapp/other
 * @param {object} input.settings { paymentMethods, tax, allowCashTax? }
 * @param {number} [input.manualDiscountCents] approved manual discount; applied before tax
 * @param {number} [input.tipCents] optional tip, applied after tax
 *
 * settings.tax shape:
 * {
 *   enabled: boolean,
 *   applyToCash: boolean,
 *   taxIncludesServiceCharge: boolean,
 *   rates: { standard: { name, ratePercent }, reduced: ... },
 *   categoryTaxClass: { [category]: 'standard' | ... | null },
 *   itemTaxClass: { [itemId]: 'standard' | null }
 * }
 *
 * A line's tax class comes from `line.taxClassId` when explicitly set (null = exempt);
 * otherwise from item override, then from its category.
 */
export function calculateBill(input) {
  const { lines = [], paymentMethod, settings = {}, manualDiscountCents = 0, tipCents = 0 } = input;
  const tier = tierForPayment(paymentMethod, settings.paymentMethods);
  const tax = settings.tax || {};
  const rounds = [];

  let subtotalCents = 0;
  let serviceChargeCents = 0;
  let baseOnlyCents = 0;
  const buckets = new Map(); // taxClassId -> taxable base cents

  for (const cartLine of lines) {
    const qty = Number(cartLine.quantity) || 0;
    if (!Number.isFinite(qty) || qty < 0) throw new Error('Invalid quantity');
    if (qty === 0) continue;
    const priced = priceLineUnit(cartLine, tier);
    const selectedCents = priced.unitPriceCents * qty;
    const cashEquivCents = priced.baseUnitCents * qty;
    subtotalCents += selectedCents;
    serviceChargeCents += priced.serviceChargeUnitCents * qty;
    baseOnlyCents += cashEquivCents;

    if (!tax.enabled) continue;
    if (tier === 'cash' && !tax.applyToCash) continue;
    const taxClassId = lineTaxClass(cartLine, tax);
    if (taxClassId === null || taxClassId === undefined) continue; // exempt

    // Tax base: for electronic lines, either the full electronic price (incl.
    // service charge) or the cash/base price. Cash lines use the cash price.
    const taxableUnitCents = tier === 'electronic' && !tax.taxIncludesServiceCharge
      ? priced.baseUnitCents
      : priced.unitPriceCents;
    const bucket = buckets.get(taxClassId) || { taxableCents: 0, selectedCents: 0 };
    bucket.taxableCents += taxableUnitCents * qty;
    bucket.selectedCents += selectedCents;
    buckets.set(taxClassId, bucket);
  }

  const appliedDiscount = Math.min(Math.max(0, Math.round(manualDiscountCents) || 0), subtotalCents);
  // Allocate the manual discount proportionally across taxable buckets based on
  // their selected-price share. This is a provisional, transparent rule and
  // must be confirmed by the accountant.
  let discountRemaining = appliedDiscount;
  let taxCents = 0;
  let taxableCents = 0;
  const taxLines = [];

  if (tax.enabled) {
    const ordered = [...buckets.entries()];
    ordered.forEach(([taxClassId, bucket], index) => {
      const rateSpec = tax.rates?.[taxClassId];
      if (!rateSpec) return;
      let discountShare;
      if (index === ordered.length - 1) {
        discountShare = discountRemaining;
      } else if (subtotalCents > 0) {
        discountShare = Math.round(appliedDiscount * bucket.selectedCents / subtotalCents);
      } else {
        discountShare = 0;
      }
      discountShare = Math.min(bucket.taxableCents, discountShare, discountRemaining);
      discountRemaining -= discountShare;
      const taxableForClass = Math.max(0, bucket.taxableCents - discountShare);
      const rate = Number(rateSpec.ratePercent) || 0;
      const taxForClass = Math.round(taxableForClass * rate / 100);
      taxableCents += taxableForClass;
      taxCents += taxForClass;
      taxLines.push({
        id: taxClassId,
        name: rateSpec.name || taxClassId,
        ratePercent: rate,
        taxableCents: taxableForClass,
        taxCents: taxForClass
      });
    });
  }

  const tip = Math.max(0, Math.round(tipCents) || 0);
  const totalCents = subtotalCents - appliedDiscount + taxCents + tip;

  rounds.push({ subtotalCents, appliedDiscount, taxableCents, taxCents, tipCents: tip, totalCents });
  return {
    tier,
    paymentMethod,
    lines: lines.map(line => ({ ...line, quantity: Number(line.quantity) || 0 })),
    subtotalCents,
    baseOnlyCents,
    serviceChargeCents,
    manualDiscountCents: appliedDiscount,
    taxableCents,
    taxLines,
    taxCents,
    tipCents: tip,
    totalCents
  };
}

export function lineTaxClass(line, tax) {
  if (line.kind === 'special') return null; // $7 special is final, no tax
  if (Object.prototype.hasOwnProperty.call(line, 'taxClassId')) return line.taxClassId;
  if (tax.itemTaxClass && Object.prototype.hasOwnProperty.call(tax.itemTaxClass, line.itemId)) {
    return tax.itemTaxClass[line.itemId];
  }
  if (tax.categoryTaxClass && Object.prototype.hasOwnProperty.call(tax.categoryTaxClass, line.category)) {
    return tax.categoryTaxClass[line.category];
  }
  return null;
}

/**
 * Convert an optional tip specification into cents.
 * `tip` forms supported: { kind:'none' } | { kind:'percent', value } |
 * { kind:'fixed', cents } | { kind:'custom', cents }
 */
export function resolveTipCents(tip, subtotalAfterDiscountCents) {
  if (!tip || tip.kind === 'none') return 0;
  if (tip.kind === 'percent') {
    const pct = Number(tip.value);
    if (!Number.isFinite(pct) || pct < 0) throw new Error('Invalid tip percent');
    return Math.round(subtotalAfterDiscountCents * pct / 100);
  }
  if (tip.kind === 'fixed' || tip.kind === 'custom') {
    const cents = Math.round(Number(tip.cents));
    if (!Number.isFinite(cents) || cents < 0) throw new Error('Invalid tip amount');
    return cents;
  }
  throw new Error('Unknown tip kind');
}

/** Whether the shop is open for a meal window at the given instant (America/New_York). */
export function mealWindowAt(date, windows = defaultMealWindows(), timeZone = 'America/New_York') {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false, hour: '2-digit', minute: '2-digit', weekday: 'short'
  }).formatToParts(date);
  const get = t => parts.find(p => p.type === t)?.value;
  let hh = Number(get('hour')); if (hh === 24) hh = 0;
  const minutes = hh * 60 + Number(get('minute'));
  const found = windows.find(w => minutes >= w.startMinute && minutes <= w.endMinute);
  return found ? { ...found, open: true } : { key: null, label: null, open: false };
}

export function defaultMealWindows() {
  return [
    { key: 'breakfast', label: 'Breakfast', start: '07:00', end: '09:59', startMinute: 7 * 60, endMinute: 9 * 60 + 59 },
    { key: 'lunch', label: 'Lunch', start: '11:00', end: '16:59', startMinute: 11 * 60, endMinute: 16 * 60 + 59 },
    { key: 'dinner', label: 'Dinner', start: '17:00', end: '18:59', startMinute: 17 * 60, endMinute: 18 * 60 + 59 }
  ];
}
