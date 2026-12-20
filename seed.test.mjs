import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCsv } from '../src/csv.js';
import { buildSeedState, flavorsForItem } from '../src/seed.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(here, '../data');
const read = name => fs.readFileSync(path.join(dataDir, name), 'utf8');
const state = buildSeedState({
  menuCsv: read('menu-items.csv'),
  flavorsCsv: read('flavors.csv'),
  specialsCsv: read('special-meals.csv')
});

test('CSV parser handles quoted commas and quotes', () => {
  const rows = parseCsv('a,b\n"x, y","He said ""hi"""\n"line1\nline2",z\n');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'He said "hi"'], ['line1\nline2', 'z']]);
});

test('seed data includes all menu categories and 35 items', () => {
  assert.equal(state.categories.length, 8);
  assert.equal(state.items.length, 35);
  assert.deepEqual(state.categories.map(c => c.name), [
    'Snow Conez', 'Sides', 'Burgers & Combos', 'Drinks & Z-Creams',
    'Breakfast', 'Add-Ons', 'Hot Dogs, Sausage & Combos', 'Unassigned'
  ]);
});

test('confirmed two-tier prices survive seed conversion in cents', () => {
  const cheeseburger = state.items.find(i => i.name === 'Cheeseburger');
  assert.equal(cheeseburger.cashPriceCents, 600);
  assert.equal(cheeseburger.electronicPriceCents, 626);
  const snowLarge = state.items.find(i => i.name === 'Large' && i.categoryId === state.categories[0].id);
  assert.equal(snowLarge.cashPriceCents, 700);
  assert.equal(snowLarge.electronicPriceCents, 728);
});

test('pending electronic prices are null, not zero', () => {
  for (const name of ['Pancakes (3 stacks)', 'Wings (7)', 'Extra Bacon / Sausage (2 strips or links)']) {
    const item = state.items.find(i => i.name === name);
    assert.ok(item, name);
    assert.ok(item.cashPriceCents > 0, name);
    assert.equal(item.electronicPriceCents, null, name);
  }
});

test('flavors are attached to the right items and inactive placeholder is excluded', () => {
  const small = state.items.find(i => i.name === 'Small' && i.categoryId === state.categories[0].id);
  assert.equal(flavorsForItem(state, small).length, 23);
  const z = state.items.find(i => i.name === 'Z-Creams (Dirty Sodas)');
  const zFlavors = flavorsForItem(state, z);
  assert.deepEqual(zFlavors.map(f => f.name), ['Vanilla', 'Chocolate']);
  const fries = state.items.find(i => i.name === 'Fries');
  assert.equal(flavorsForItem(state, fries).length, 0);
});

test('three loyalty specials are seeded as final $7 with no tax/service charge', () => {
  assert.equal(state.specials.length, 3);
  assert.deepEqual(state.specials.map(s => s.mealWindow), ['breakfast', 'lunch', 'dinner']);
  for (const s of state.specials) {
    assert.equal(s.priceCents, 700);
    assert.equal(s.includesTax, false);
    assert.equal(s.includesServiceCharge, false);
    assert.equal(s.punchEligible ?? s.earnsPunch, true);
  }
});
