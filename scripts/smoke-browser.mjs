/**
 * End-to-end smoke test for the SAUNz POS prototype using Chrome DevTools Protocol.
 * Requires the local server at http://127.0.0.1:4173 (npm run serve).
 * Usage: node scripts/smoke-browser.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.CDP_PORT || 9333);
const URL = process.env.POS_URL || 'http://127.0.0.1:4173/?local=1';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'saunz-pos-smoke-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let chrome;
let cdp;
const errors = [];

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = new Map();
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const listener of this.events.get(msg.method) || []) listener(msg.params);
      }
    });
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('WebSocket connection failed')), { once: true });
    });
  }
  on(method, listener) {
    if (!this.events.has(method)) this.events.set(method, []);
    this.events.get(method).push(listener);
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

async function getPageTarget() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find(t => t.type === 'page' && t.url.startsWith(URL));
        if (page) return page;
      }
    } catch { /* retry */ }
    await sleep(150);
  }
  throw new Error('Chrome DevTools target did not appear');
}

async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, userGesture: true
  });
  if (result.exceptionDetails) {
    const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
    throw new Error(`Evaluation failed: ${desc}`);
  }
  return result.result.value;
}

async function waitFor(expression, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await evaluate(`Boolean(${expression})`)) return;
    await sleep(60);
  }
  throw new Error(`Timed out waiting for: ${expression}`);
}

async function click(selector) {
  const clicked = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'MISSING';
    if (el.disabled) return 'DISABLED';
    el.click();
    return 'OK';
  })()`);
  assert.equal(clicked, 'OK', `click ${selector}: ${clicked}`);
  await sleep(60);
}

async function text(selector) {
  return evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent?.trim().replace(/\\s+/g, ' ')`);
}

const checks = [];
function ok(label) { checks.push(label); console.log('PASS', label); }

async function main() {
  chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${profile}`,
    `--remote-debugging-port=${PORT}`, '--remote-allow-origins=*', '--window-size=1440,1100', URL
  ], { stdio: 'ignore', windowsHide: true });

  const target = await getPageTarget();
  cdp = new CDP(target.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Log.enable');
  cdp.on('Runtime.exceptionThrown', e => errors.push(e.exceptionDetails?.exception?.description || e.exceptionDetails?.text || 'exception'));
  cdp.on('Log.entryAdded', e => { if (e.entry?.level === 'error') errors.push('LOG: ' + e.entry.text); });

  await waitFor(`document.querySelector('.pos-layout')`);
  ok('POS shell renders');

  const seed = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1'))`);
  assert.equal(seed.items.length, 35);
  assert.equal(seed.specials.length, 3);
  ok('seed state saved with 35 items and 3 specials');

  // Open Burgers & Combos and add one Cheeseburger.
  await click('[data-action="select-category"][data-category="cat-burgers-combos"]');
  const cheeseburger = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1')).items.find(i => i.name === 'Cheeseburger').id`);
  await click(`[data-action="add-item"][data-id="${cheeseburger}"]`);
  assert.equal(await text('.total-row.grand .val'), '$6.00');
  assert.equal(await text('.cl-name'), 'Cheeseburger');
  ok('Cheeseburger adds at cash price $6.00');

  // Switch to Card: second price $6.26, service charge $0.26.
  await click('[data-action="select-payment"][data-method="card"]');
  assert.equal(await text('.total-row.grand .val'), '$6.26');
  const totalText = await evaluate(`document.querySelector('.totals').textContent`);
  assert.match(totalText, /Non-cash service charge/);
  assert.match(totalText, /\$0\.26/);
  ok('Card switches to $6.26 with $0.26 non-cash service charge');

  // Scanning a loyalty card is required before a $7 special can be added.
  await click('[data-action="select-category"][data-category="specials"]');
  assert.equal(await evaluate(`document.querySelector('[data-action="add-special"]').disabled`), true);
  const demoCard = '99990000000012';
  await evaluate(`(() => { const i = document.getElementById('loyaltyCardInput'); i.value = '${demoCard}'; document.querySelector('[data-action="lookup-loyalty"]').click(); return true; })()`);
  await sleep(100);
  const loyaltyPanel = await text('.loyalty-panel');
  assert.match(loyaltyPanel, /Demo Active/);
  assert.match(loyaltyPanel, /3 \/ 10/);
  ok('Loyalty card scan attaches member and shows 3/10 punches');

  // Add the currently open Lunch special ($7 all payment methods, no tax/service).
  const lunchSpecial = seed.specials.find(s => s.mealWindow === 'lunch');
  await click(`[data-action="add-special"][data-id="${lunchSpecial.id}"]`);
  assert.equal(await text('.total-row.grand .val'), '$13.26');
  ok('$7 Lunch special adds for the scanned Active card at final $7 with no service charge');

  // Add tip: 15% of $13.26 = $1.99.
  await click('[data-action="open-tip"]');
  await click('[data-action="set-tip"][data-kind="percent"][data-value="15"]');
  assert.equal(await text('.total-row.grand .val'), '$15.25');
  const totalsAfterTip = await evaluate(`document.querySelector('.totals').textContent`);
  assert.match(totalsAfterTip, /\$1\.99/);
  ok('15% tip adds after tax, total $15.25');

  // Add manual discount: 10% of $13.26 -> $1.33. Tip recalculates to 15% of $11.93 = $1.79.
  await click('[data-action="open-discount"]');
  await evaluate(`(() => { const f = document.querySelector('form[data-form="discount"]'); f.elements.percent.value = '10'; f.requestSubmit(); return true; })()`);
  await sleep(80);
  assert.equal(await text('.total-row.grand .val'), '$13.72');
  ok('10% manual discount reduces taxable subtotal and tip recalculates');

  // Checkout modal: $13.72, reference 1001, button locked until Chase confirmation.
  await click('[data-action="open-checkout"]');
  await waitFor(`document.querySelector('.modal-card')`);
  assert.equal(await text('.checkout-total .ct-value'), '$13.72');
  assert.equal(await text('.ref-chip'), '1001');
  assert.equal(await evaluate(`document.querySelector('[data-action="mark-paid"]').disabled`), true);
  ok('checkout shows total $13.72 and Chase reference 1001');
  await click('[data-change="chase-confirmed"]');
  await waitFor(`!document.querySelector('[data-action="mark-paid"]').disabled`);
  await click('[data-action="mark-paid"]');
  await waitFor(`document.querySelector('.receipt-sheet')`);
  assert.equal(await text('.receipt-sheet .rs-total .r'), '$13.72');
  const saved = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1'))`);
  assert.equal(saved.orders.length, 1);
  assert.equal(saved.orders[0].refCode, '1001');
  assert.equal(saved.orders[0].totalCents, 1372);
  assert.equal(saved.counters.refByDate[saved.orders[0].businessDate], 1002);
  assert.equal(saved.cards.find(c => c.number === demoCard).punchCount, 4);
  assert.equal(saved.loyaltyTransactions.length, 1);
  assert.equal(saved.loyaltyTransactions[0].type, 'special');
  assert.equal(saved.orders[0].loyalty.type, 'special');
  assert.equal(await evaluate(`document.querySelectorAll('.cart-line').length`), 0);
  ok('Paid order saved, receipt shown, cart cleared, ref advanced, card earned 1 punch');

  await click('.modal-card [data-action="close-modal"]');

  // Orders screen and reconciliation check.
  await click('[data-action="navigate"][data-view="orders"]');
  await waitFor(`document.querySelector('.data-table')`);
  const ordersText = await evaluate(`document.querySelector('.main').textContent`);
  assert.match(ordersText, /1001/);
  assert.match(ordersText, /\$13\.72/);
  ok('Orders & reconciliation shows the paid order');
  await click('[data-change="reconcile"]');
  assert.equal(await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1')).orders[0].reconciled`), true);
  ok('Reconciliation checkbox persists');

  // Role guard: cashier cannot see Admin tabs and is moved off Orders.
  await evaluate(`(() => { const s = document.getElementById('roleSwitch'); s.value = 'cashier'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(80);
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-view="menu"]'))`), false);
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-view="settings"]'))`), false);
  assert.equal(await evaluate(`Boolean(document.querySelector('.pos-layout'))`), true);
  ok('Cashier role cannot see Admin tabs; view returns to New sale');

  // Back to Admin, open Menu manager, edit Cheeseburger cash price and save.
  await evaluate(`(() => { const s = document.getElementById('roleSwitch'); s.value = 'admin'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(60);
  await click('[data-action="navigate"][data-view="menu"]');
  await waitFor(`document.querySelectorAll('.panel').length > 3`);
  await click(`[data-action="open-item"][data-id="${cheeseburger}"]`);
  await waitFor(`document.querySelector('form[data-form="item"]')`);
  await evaluate(`(() => { const f = document.querySelector('form[data-form="item"]'); f.elements.cash.value = '5.50'; f.requestSubmit(); return true; })()`);
  await sleep(100);
  const edited = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1')).items.find(i => i.name === 'Cheeseburger')`);
  assert.equal(edited.cashPriceCents, 550);
  assert.equal(edited.electronicPriceCents, 626);
  assert.equal(edited.cashPriceCents < edited.electronicPriceCents, true);
  ok('Admin menu edit saved in localStorage (new cash price $5.50; electronic remains $6.26)');

  // An invalid price edit (electronic below cash) must be rejected and must not persist.
  await click(`[data-action="open-item"][data-id="${cheeseburger}"]`);
  await waitFor(`document.querySelector('form[data-form="item"]')`);
  await evaluate(`(() => { const f = document.querySelector('form[data-form="item"]'); f.elements.cash.value = '9.00'; f.requestSubmit(); return true; })()`);
  await sleep(100);
  const afterBadEdit = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1')).items.find(i => i.name === 'Cheeseburger')`);
  assert.equal(afterBadEdit.cashPriceCents, 550);
  assert.equal(await evaluate(`Boolean(document.querySelector('form[data-form="item"]'))`), true);
  ok('Invalid price edit rejected; edit modal stays open');

  // Close the rejected edit, then configure tax through the editable Settings form.
  await click('.modal-card [data-action="close-modal"]');
  await click('[data-action="navigate"][data-view="settings"]');
  await waitFor(`document.querySelector('form[data-form="settings"]')`);
  await evaluate(`(() => { const f = document.querySelector('form[data-form="settings"]'); f.elements.taxRate.value = '7'; f.requestSubmit(); return true; })()`);
  await sleep(100);
  const taxSaved = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1')).settings.tax.rates.standard.ratePercent`);
  assert.equal(taxSaved, 7);
  ok('Admin settings form saves editable tax rate (7% in this test profile)');

  // Settings immediately drive pricing: card Cheeseburger $6.26 + 7% tax = $6.70.
  await click('[data-action="navigate"][data-view="sale"]');
  await click('[data-action="select-category"][data-category="cat-burgers-combos"]');
  await click(`[data-action="add-item"][data-id="${cheeseburger}"]`);
  await click('[data-action="select-payment"][data-method="card"]');
  assert.equal(await text('.total-row.grand .val'), '$6.70');
  ok('Tax setting immediately applies to a new sale ($6.26 + 7% = $6.70)');

  // Admin adds a new category and a new item in it.
  await click('[data-action="navigate"][data-view="menu"]');
  await click('[data-action="open-category"]');
  await waitFor(`document.querySelector('form[data-form="category"]')`);
  await evaluate(`(() => { const f = document.querySelector('form[data-form="category"]'); f.elements.name.value = 'Desserts'; f.requestSubmit(); return true; })()`);
  await sleep(100);
  const newCat = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1')).categories.find(c => c.name === 'Desserts')`);
  assert.ok(newCat?.id);
  await click(`[data-action="open-item"][data-category="${newCat.id}"]`);
  await waitFor(`document.querySelector('form[data-form="item"]')`);
  await evaluate(`(() => { const f = document.querySelector('form[data-form="item"]'); f.elements.name.value = 'Test Dessert'; f.elements.cash.value = '2.50'; f.elements.electronic.value = '2.65'; f.requestSubmit(); return true; })()`);
  await sleep(100);
  const newItem = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1')).items.find(i => i.name === 'Test Dessert')`);
  assert.ok(newItem?.id);
  assert.equal(newItem.cashPriceCents, 250);
  assert.equal(newItem.electronicPriceCents, 265);
  assert.equal(newItem.categoryId, newCat.id);
  ok('Admin can add a new category and a new item with both price tiers');

  // Full refund of today's special order reverses its punch and marks the order refunded.
  const firstOrderId = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1')).orders[0].id`);
  await click('[data-action="navigate"][data-view="orders"]');
  await click(`[data-action="open-refund"][data-order-id="${firstOrderId}"]`);
  await waitFor(`document.querySelector('form[data-form="refund"]')`);
  await click('form[data-form="refund"] [data-change="chase-confirmed"]');
  assert.equal(await evaluate(`Boolean(document.querySelector('form[data-form="refund"]'))`), true);
  await evaluate(`(() => { const f = document.querySelector('form[data-form="refund"]'); f.elements.reason.value = 'Test full refund'; f.requestSubmit(); return true; })()`);
  await sleep(100);
  const refundedState = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1'))`);
  assert.equal(refundedState.orders[0].status, 'refunded');
  assert.equal(refundedState.cards.find(c => c.number === demoCard).punchCount, 3);
  assert.equal(refundedState.loyaltyTransactions[0].status, 'voided');
  assert.equal(refundedState.orders[0].loyalty.reversed, true);
  assert.match(await evaluate(`document.querySelector('.main').textContent`), /Refunded/);
  ok('Full refund marks order refunded and reverses the earned punch');

  // Fresh reload for loyalty flows that depend on the seeded demo cards.
  await evaluate(`(() => { localStorage.removeItem('saunz-pos-state-v1'); sessionStorage.removeItem('saunz-pos-demo-role'); location.reload(); return true; })()`);
  await sleep(350);
  await waitFor(`document.querySelector('.pos-layout')`);
  ok('Fresh reload reseeds the local prototype');

  // FREE meal: scan the demo card with 10 punches, redeem current-window special at $0 with no Chase entry.
  await evaluate(`(() => { const i = document.getElementById('loyaltyCardInput'); i.value = '99990000000038'; document.querySelector('[data-action="lookup-loyalty"]').click(); return true; })()`);
  await sleep(100);
  assert.match(await text('.loyalty-panel'), /Demo Free/);
  await click('[data-action="select-category"][data-category="specials"]');
  assert.equal(await evaluate(`document.querySelector('[data-action="add-special"][data-id="${lunchSpecial.id}"]').disabled`), false);
  await click(`[data-action="add-special"][data-id="${lunchSpecial.id}"]`);
  assert.equal(await text('.total-row.grand .val'), '$0.00');
  await click('[data-action="open-checkout"]');
  await waitFor(`document.querySelector('.modal-card')`);
  assert.equal(await text('.modal-head h3'), 'Serve FREE meal');
  assert.equal(await text('.checkout-total .ct-value'), '$0.00');
  assert.equal(await text('.ref-chip'), 'NO CHARGE');
  await click('[data-change="chase-confirmed"]');
  await waitFor(`!document.querySelector('[data-action="mark-paid"]').disabled`);
  await click('[data-action="mark-paid"]');
  await waitFor(`document.querySelector('.receipt-sheet')`);
  const freeState = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1'))`);
  assert.equal(freeState.orders.length, 1);
  assert.equal(freeState.orders[0].totalCents, 0);
  assert.equal(freeState.orders[0].chaseEntryRequired, false);
  assert.equal(freeState.orders[0].reconciled, true);
  assert.match(freeState.orders[0].refCode, /^F/);
  assert.equal(freeState.cards.find(c => c.number === '99990000000038').status, 'Completed');
  assert.equal(freeState.loyaltyTransactions[0].type, 'free');
  assert.equal(freeState.counters.refByDate[freeState.orders[0].businessDate], undefined);
  const receiptText = await text('.receipt-sheet');
  assert.match(receiptText, /FREE meal/);
  assert.match(receiptText, /\$0\.00/);
  ok('FREE meal redeems at $0, completes card, adds no punch and needs no Chase entry');
  await click('.modal-card [data-action="close-modal"]');

  // Unissued stock card opens registration; registering links a new customer and attaches the card.
  await evaluate(`(() => { const i = document.getElementById('loyaltyCardInput'); i.value = '99990000000061'; document.querySelector('[data-action="lookup-loyalty"]').click(); return true; })()`);
  await waitFor(`document.querySelector('form[data-form="register-loyalty"]')`);
  assert.equal(await evaluate(`document.querySelector('form[data-form="register-loyalty"]').elements.cardNumber.value`), '99990000000061');
  await evaluate(`(() => { const f = document.querySelector('form[data-form="register-loyalty"]'); f.elements.lastName.value = 'Test Customer'; f.elements.phoneLast4.value = '4321'; f.requestSubmit(); return true; })()`);
  await sleep(100);
  const regState = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1'))`);
  const registeredCard = regState.cards.find(c => c.number === '99990000000061');
  assert.equal(registeredCard.status, 'Active');
  assert.equal(registeredCard.punchCount, 0);
  const registeredCustomer = regState.customers.find(c => c.id === registeredCard.customerId);
  assert.equal(registeredCustomer.lastName, 'Test Customer');
  assert.equal(registeredCustomer.phoneLast4, '4321');
  assert.match(await text('.loyalty-panel'), /Test Customer/);
  assert.match(await text('.loyalty-panel'), /0 \/ 10/);
  ok('Scanning an Unissued card and registering creates customer, activates card and attaches 0/10 card');

  // Lost-card replacement: search a customer, mark an Active card Lost, give an Unissued card the same punches.
  await click('[data-action="navigate"][data-view="cards"]');
  await waitFor(`document.querySelector('form[data-form="card-search"]')`);
  await evaluate(`(() => { const f = document.querySelector('form[data-form="card-search"]'); f.elements.lastName.value = 'Demo Nine'; f.elements.phoneLast4.value = '2222'; f.requestSubmit(); return true; })()`);
  await sleep(100);
  await click('[data-action="open-replace"][data-card-number="99990000000020"]');
  await waitFor(`document.querySelector('form[data-form="replace-card"]')`);
  await evaluate(`(() => { const f = document.querySelector('form[data-form="replace-card"]'); f.elements.newCardNumber.value = '99990000000079'; f.querySelector('input[name="confirmed"]').click(); f.requestSubmit(); return true; })()`);
  await sleep(100);
  const replacedState = await evaluate(`JSON.parse(localStorage.getItem('saunz-pos-state-v1'))`);
  const lostOld = replacedState.cards.find(c => c.number === '99990000000020');
  const freshReplacement = replacedState.cards.find(c => c.number === '99990000000079');
  assert.equal(lostOld.status, 'Lost');
  assert.equal(lostOld.replacedByCardNumber, '99990000000079');
  assert.equal(freshReplacement.status, 'Active');
  assert.equal(freshReplacement.customerId, lostOld.customerId);
  assert.equal(freshReplacement.punchCount, 9);
  assert.equal(freshReplacement.replacedFromCardNumber, '99990000000020');
  assert.match(await evaluate(`document.querySelector('.main').textContent`), /Replaced by ••0079/);
  ok('Lost-card replacement makes old card Lost and moves same customer + 9 punches to new card');

  // Responsive check: emulate a 390px phone viewport; no horizontal page overflow.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await evaluate('location.reload(); true');
  await sleep(450);
  await waitFor(`document.querySelector('.pos-layout')`);
  const viewport = await evaluate(`JSON.stringify({ innerWidth, scrollWidth: document.documentElement.scrollWidth })`);
  const dims = JSON.parse(viewport);
  assert.equal(dims.innerWidth, 390);
  assert.ok(dims.scrollWidth <= dims.innerWidth, `horizontal overflow at 390px: ${viewport}`);
  assert.equal(await evaluate(`Boolean(document.querySelector('.cat-tabs'))`), true);
  ok('Mobile 390px viewport renders without horizontal overflow');

  assert.deepEqual(errors, [], 'browser errors: ' + errors.join(' | '));
  console.log(`\nAll ${checks.length} browser smoke checks passed.`);
}

main().catch(err => { console.error('SMOKE FAILED:', err.stack || err); process.exitCode = 1; })
  .finally(async () => {
    try { if (cdp) await Promise.race([cdp.send('Browser.close'), sleep(800)]); } catch {}
    try { chrome?.kill(); } catch {}
    await sleep(250);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  });
