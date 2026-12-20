import { csvToObjects } from './csv.js';
import { digitsToCents, defaultMealWindows } from './pricing.js';

function slug(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'item';
}

function uniqueId(base, used) {
  let id = base;
  let n = 2;
  while (used.has(id)) id = `${base}-${n++}`;
  used.add(id);
  return id;
}

/**
 * Build the full local demo state from the three approved seed CSVs.
 * Every later edit in Admin updates this state and is persisted in localStorage.
 */
export function buildSeedState({ menuCsv, flavorsCsv, specialsCsv }) {
  const menuRows = csvToObjects(menuCsv);
  const flavorRows = csvToObjects(flavorsCsv);
  const specialRows = csvToObjects(specialsCsv);
  const usedCategoryIds = new Set();
  const usedItemIds = new Set();
  const usedFlavorIds = new Set();

  const categories = [];
  const categoryByName = new Map();
  for (const row of menuRows) {
    const categoryName = row.category || 'Other';
    if (!categoryByName.has(categoryName)) {
      const id = uniqueId(`cat-${slug(categoryName)}`, usedCategoryIds);
      const cat = { id, name: categoryName, active: true };
      categories.push(cat);
      categoryByName.set(categoryName, cat);
    }
  }
  // "Unassigned" is a holding category for items whose menu section is still
  // being confirmed; always show it last rather than between real sections.
  const unassignedIndex = categories.findIndex(c => c.name === 'Unassigned');
  if (unassignedIndex >= 0) categories.push(categories.splice(unassignedIndex, 1)[0]);

  const items = menuRows.map((row) => {
    const category = categoryByName.get(row.category || 'Other');
    const id = uniqueId(`item-${slug(row.item_name)}`, usedItemIds);
    return {
      id,
      categoryId: category.id,
      name: row.item_name,
      description: row.description || '',
      cashPriceCents: row.cash_price_usd ? digitsToCents(row.cash_price_usd) : null,
      electronicPriceCents: row.zelle_card_cashapp_price_usd ? digitsToCents(row.zelle_card_cashapp_price_usd) : null,
      priceStatus: row.price_status || 'provisional',
      notes: row.notes || '',
      active: true,
      taxClassId: undefined // undefined = follow category default; null = explicitly exempt
    };
  });

  const itemByName = new Map(items.map(i => [i.name, i]));
  const flavors = flavorRows.map((row) => {
    const id = uniqueId(`flavor-${slug(row.option_name)}`, usedFlavorIds);
    const applies = row.applies_to || '';
    let targetType = 'unassigned';
    let targetId = null;
    if (/^Snow Conez/i.test(applies)) {
      targetType = 'category';
      targetId = categoryByName.get('Snow Conez')?.id || null;
    } else if (/^Z-Creams/i.test(applies)) {
      targetType = 'item';
      targetId = itemByName.get('Z-Creams (Dirty Sodas)')?.id || null;
    }
    return {
      id,
      name: row.option_name,
      optionGroup: row.option_group || 'Option',
      appliesTo: applies,
      targetType,
      targetId,
      active: String(row.is_active).toLowerCase() === 'yes',
      notes: row.notes || ''
    };
  });

  const specials = specialRows.map((row) => {
    const mealKey = String(row.meal_window || '').toLowerCase();
    return {
      id: `special-${mealKey}`,
      mealWindow: mealKey,
      name: row.special_name,
      description: row.components_display_from_banner || '',
      priceCents: digitsToCents(row.menu_price_final_usd || '7.00'),
      includesTax: String(row.includes_tax).toLowerCase() === 'yes',
      includesServiceCharge: String(row.includes_service_charge).toLowerCase() === 'yes',
      earnsPunch: String(row.earns_punch).toLowerCase() === 'yes',
      freeMealEligible: String(row.free_meal_eligible).toLowerCase() === 'yes',
      active: String(row.active).toLowerCase() === 'yes',
      componentsStatus: row.components_status || 'pending-admin-config',
      notes: row.notes || ''
    };
  });

  const categoryTaxClass = {};
  for (const c of categories) categoryTaxClass[c.id] = 'standard';

  const settings = {
    business: {
      name: 'SAUNz Snack Shack',
      address: '805 Waterway Pl, Longwood, FL 32750',
      phone: '1 (848) 893-6640',
      footer: 'Thank you for supporting SAUNz Snack Shack!'
    },
    timeZone: 'America/New_York',
    paymentMethods: {
      cash:    { label: 'Cash',     tier: 'cash',       chaseLabel: 'Cash' },
      card:    { label: 'Card',     tier: 'electronic', chaseLabel: 'Card' },
      zelle:   { label: 'Zelle',    tier: 'electronic', chaseLabel: 'Other' },
      cashapp: { label: 'Cash App', tier: 'electronic', chaseLabel: 'Other' },
      other:   { label: 'Other',    tier: 'electronic', chaseLabel: 'Other' }
    },
    orderTypes: { counter: true, takeaway: true, dineIn: false, tableNumber: false },
    tax: {
      enabled: true,
      applyToCash: false,
      taxIncludesServiceCharge: true,
      rates: { standard: { name: 'Sales tax', ratePercent: 0 } },
      categoryTaxClass,
      itemTaxClass: {}
    },
    tips: { enabled: true, presets: [10, 15, 20], allowCustom: true },
    discounts: { enabled: true, allowPercent: true, allowFixed: true, cashierCanApply: false },
    chase: { referenceRequired: true, refStart: 1001 },
    loyalty: { punchesRequired: 10 }
  };

  // Synthetic training cards only (prefix 9999). They are not real customer cards.
  const seedTime = '2026-01-01T12:00:00.000Z';
  const customers = [
    { id: 'C000001', lastName: 'Demo Active', phoneLast4: '1111', createdAt: seedTime, createdBy: 'seed' },
    { id: 'C000002', lastName: 'Demo Nine', phoneLast4: '2222', createdAt: seedTime, createdBy: 'seed' },
    { id: 'C000003', lastName: 'Demo Free', phoneLast4: '3333', createdAt: seedTime, createdBy: 'seed' },
    { id: 'C000004', lastName: 'Demo Done', phoneLast4: '4444', createdAt: seedTime, createdBy: 'seed' },
    { id: 'C000005', lastName: 'Demo Lost', phoneLast4: '5555', createdAt: seedTime, createdBy: 'seed' }
  ];
  const demoCard = (number, customerId, status, punchCount, note = 'DEMO training card — not a real customer') => ({
    number, customerId, status, punchCount, issuedAt: customerId ? seedTime : '',
    issuedBy: customerId ? 'seed' : '', completedAt: '', notes: note
  });
  const cards = [
    demoCard('99990000000012', 'C000001', 'Active', 3),
    demoCard('99990000000020', 'C000002', 'Active', 9),
    demoCard('99990000000038', 'C000003', 'Active', 10, 'DEMO free meal ready'),
    demoCard('99990000000046', 'C000004', 'Completed', 10, 'DEMO completed card'),
    demoCard('99990000000053', 'C000005', 'Lost', 5, 'DEMO lost card'),
    demoCard('99990000000061', '', 'Unissued', 0, 'DEMO stock card'),
    demoCard('99990000000079', '', 'Unissued', 0, 'DEMO stock card'),
    demoCard('99990000000087', '', 'Unissued', 0, 'DEMO stock card'),
    demoCard('99990000000095', '', 'Unissued', 0, 'DEMO stock card'),
    demoCard('99990000000103', '', 'Unissued', 0, 'DEMO stock card')
  ];

  return {
    version: 2,
    createdAt: new Date().toISOString(),
    settings,
    categories,
    items,
    flavors,
    specials,
    customers,
    cards,
    loyaltyTransactions: [],
    orders: [],
    counters: { refByDate: {} },
    mealWindows: defaultMealWindows()
  };
}

/** Return the active option list for an item (category-targeted flavors first). */
export function flavorsForItem(state, item) {
  if (!item) return [];
  return state.flavors.filter(f => f.active && (
    (f.targetType === 'category' && f.targetId === item.categoryId) ||
    (f.targetType === 'item' && f.targetId === item.id)
  ));
}

export function findCategory(state, id) {
  return state.categories.find(c => c.id === id);
}

export function findItem(state, id) {
  return state.items.find(i => i.id === id);
}
