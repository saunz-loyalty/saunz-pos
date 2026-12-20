import {
  calculateBill, previewTotals, priceLineUnit, tierForPayment, formatMoney, digitsToCents,
  centsToInput, resolveTipCents, mealWindowAt
} from './src/pricing.js';
import { buildSeedState, flavorsForItem, findCategory, findItem } from './src/seed.js';
import {
  loyaltySnapshot, registerLoyaltyCard, applyLoyaltyForPaidOrder, voidLoyaltyForOrder, replaceLostCard,
  cleanLastName, formatCardNumber
} from './src/loyalty.js';
import { generateCardBatch, batchSummaries, unissuedCardsForBatch } from './src/card-batches.js';
import { addDaysDateKey, buildReport } from './src/reports.js';
import { CloudClient, configDocFromState, stateFromBootstrap } from './src/cloud.js';

const STORAGE_KEY = 'saunz-pos-state-v1';
const ROLE_KEY = 'saunz-pos-demo-role';
const DEMO_ROLES = ['admin', 'manager', 'cashier'];
const ROLE_LABELS = { admin: 'Admin', manager: 'Manager', cashier: 'Cashier' };

let state;
let role = 'admin';
let view = 'sale';
let activeCategoryId = null;
let cart = [];
let paymentMethod = 'cash';
let orderType = 'counter';
let tableNumber = '';
let tipState = { kind: 'none' };
let discountState = { kind: 'none', value: '' };
let modal = null;
let chaseConfirmed = false;
let attachedCardNumber = null;
let cardLookup = { searched: false, lastName: '', phoneLast4: '' };
let toastTimer = null;

// Cloud/Supabase mode is selected in init() from config.js + URL flags.
let cloudMode = false;
let cloud = null;
let cloudUser = null;
let cloudLoginError = '';
let cloudLoginBusy = false;
let cloudReservedRef = null;
let cloudConfigTimer = null;
let batchPrint = { label: '', partSize: 25, busy: false, message: '', error: false };
let cardFrontImagePromise = null;
let reportState = { loaded: false, loading: false, error: '', from: '', to: '', orders: [], loyaltyTransactions: [], replacements: [] };
let pendingFocusSelector = null;
let staffState = { loaded: false, loading: false, error: '', list: [], autoConfirm: null };

const CARD_FRONT_URL = 'https://raw.githubusercontent.com/saunz-loyalty/loyalty-app/main/card-front.png';

const $ = (sel, root = document) => root.querySelector(sel);

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function makeUuid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function save() {
  if (cloudMode) { scheduleCloudConfigSync(); return; }
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
  catch (err) { showToast('Could not save locally: ' + err.message, 'error'); }
}

function showToast(message, type = 'ok') {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.className = `toast show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 2800);
}

async function readSeedFile(name) {
  const res = await fetch(new URL(`./data/${name}`, import.meta.url), { cache: 'no-store' });
  if (!res.ok) throw new Error(`Could not load ${name} (${res.status})`);
  return res.text();
}

async function loadFreshSeed() {
  const [menuCsv, flavorsCsv, specialsCsv] = await Promise.all([
    readSeedFile('menu-items.csv'), readSeedFile('flavors.csv'), readSeedFile('special-meals.csv')
  ]);
  return buildSeedState({ menuCsv, flavorsCsv, specialsCsv });
}

/* ------------------------- cloud state helpers ------------------------- */

function applyCloudBootstrap(boot) {
  state = stateFromBootstrap(boot, state);
  if (boot.me) { cloudUser = boot.me; role = cloudUser.role; }
  if (!allowedViews().includes(view)) view = 'sale';
  const cats = state.categories.filter(c => c.active);
  if (activeCategoryId !== 'specials' && !cats.some(c => c.id === activeCategoryId)) {
    activeCategoryId = cats[0]?.id || null;
  }
}

async function cloudReload() {
  const boot = await cloud.bootstrap();
  applyCloudBootstrap(boot);
  return state;
}

/**
 * Admin config edits mutate the in-memory state, then call save(). In cloud mode
 * save() debounces a pos_replace_config RPC and reloads the authoritative state.
 */
function scheduleCloudConfigSync() {
  if (!cloudMode) return;
  clearTimeout(cloudConfigTimer);
  cloudConfigTimer = setTimeout(async () => {
    cloudConfigTimer = null;
    if (!cloudMode || !cloudUser) return;
    try {
      await cloud.replaceConfig(configDocFromState(state));
      await cloudReload();
      if (cloudMode && cloudUser) render();
    } catch (err) {
      showToast(err.message || 'Could not sync the settings to the cloud.', 'error');
      try { await cloudReload(); } catch { /* keep the error visible */ }
      if (cloudMode && cloudUser) render();
    }
  }, 350);
}

async function handleCloudFailure(err, { reload = true } = {}) {
  const message = err?.message || String(err);
  if (err?.status === 401 || /AUTH_REQUIRED/i.test(message)) {
    cloudUser = null;
    state = null;
    modal = null;
    cart = [];
    cloudReservedRef = null;
    cloudLoginError = 'Your session expired. Please sign in again.';
    render();
    return;
  }
  showToast(message || 'Cloud request failed.', 'error');
  if (reload) {
    try { await cloudReload(); } catch { /* ignore reload error */ }
  }
  if (cloudMode && cloudUser) render();
}

function getEtDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: state.settings.timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const get = type => parts.find(p => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function formatEtTime(isoOrDate, withDate = false) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: state.settings.timeZone,
    ...(withDate ? { month: 'short', day: 'numeric' } : {}),
    hour: 'numeric', minute: '2-digit'
  }).format(d);
}

function currentWindowLabel() {
  const w = mealWindowAt(new Date(), state.mealWindows, state.settings.timeZone);
  const now = new Intl.DateTimeFormat('en-US', {
    timeZone: state.settings.timeZone, weekday: 'short', hour: 'numeric', minute: '2-digit'
  }).format(new Date());
  return { window: w, label: w.open ? `${w.label} special is open` : 'No $7 special right now', now };
}

function getNextRef() {
  if (cloudMode && cloudReservedRef) return cloudReservedRef;
  const today = getEtDateKey();
  return state.counters.refByDate[today] || state.settings.chase.refStart || 1001;
}

function getNextFreeRef() {
  const today = getEtDateKey();
  return 'F' + (state.counters.freeByDate?.[today] || 1001);
}

function getTodayOrders() {
  const today = getEtDateKey();
  return state.orders.filter(o => getEtDateKey(new Date(o.createdAt)) === today);
}

function getOrder(orderId) {
  return state.orders.find(o => o.id === orderId);
}

function currentLoyalty() {
  if (!attachedCardNumber) return null;
  return loyaltySnapshot(state, attachedCardNumber, new Date());
}

function lookupLoyaltyCard(raw) {
  const snap = loyaltySnapshot(state, raw, new Date());
  if (!snap.ok) { showToast(snap.error || 'Card not found.', 'error'); return; }
  if (snap.card.status === 'Unissued') {
    pendingFocusSelector = '#registerLastNameInput';
    modal = { type: 'register-loyalty', cardNumber: snap.number };
    render();
    return;
  }
  if (!snap.usable) { showToast(snap.message, 'error'); return; }
  attachedCardNumber = snap.number;
  chaseConfirmed = false;
  if (modal?.type === 'checkout') modal = null;
  render();
  showToast(`${snap.customer?.lastName || 'Customer'} · ${snap.punches}/${snap.punchesRequired} punches.`);
}

function getDiscountCents(subtotalCents) {
  if (discountState.kind === 'none') return 0;
  if (discountState.kind === 'percent') {
    const pct = Number(discountState.value);
    if (!Number.isFinite(pct) || pct <= 0) return 0;
    return Math.min(subtotalCents, Math.round(subtotalCents * pct / 100));
  }
  try { return Math.min(subtotalCents, Math.max(0, digitsToCents(discountState.value))); }
  catch { return 0; }
}

/** Current bill or a readable error (missing electronic price, etc.). */
function getBillInfo() {
  if (!cart.length) return { bill: null, error: null };
  try {
    const base = calculateBill({ lines: cart, paymentMethod, settings: state.settings });
    const discountCents = getDiscountCents(base.subtotalCents);
    const afterDiscount = base.subtotalCents - discountCents;
    const tipCents = resolveTipCents(tipState, afterDiscount);
    const bill = calculateBill({
      lines: cart, paymentMethod, settings: state.settings, manualDiscountCents: discountCents, tipCents
    });
    return { bill, error: null };
  } catch (err) {
    return { bill: null, error: err.message || 'Could not calculate this bill.' };
  }
}

function clearSaleAdjustments() {
  tipState = { kind: 'none' };
  discountState = { kind: 'none', value: '' };
  chaseConfirmed = false;
  attachedCardNumber = null;
}

function findCartLine(key) { return cart.find(l => l.key === key); }

function addCartItem(item, option = '') {
  const key = `${item.id}|${option}`;
  const existing = findCartLine(key);
  if (existing) existing.quantity++;
  else cart.push({
    key, kind: 'regular', itemId: item.id, name: item.name, option: option || '',
    category: item.categoryId, cashPriceCents: item.cashPriceCents,
    electronicPriceCents: item.electronicPriceCents, quantity: 1
  });
  chaseConfirmed = false;
}

function addSpecialToCart(special, mode) {
  const key = `special|${special.id}|${mode}`;
  cart.push({
    key, kind: 'special', itemId: special.id, name: special.name, option: '', quantity: 1,
    specialPriceCents: mode === 'free' ? 0 : special.priceCents, category: special.mealWindow,
    loyalty: { mode, cardNumber: attachedCardNumber, specialId: special.id, specialName: special.name, mealWindow: special.mealWindow }
  });
  chaseConfirmed = false;
}

function changeQty(key, delta) {
  const line = findCartLine(key);
  if (!line) return;
  if (line.kind === 'special' && delta > 0) {
    showToast('Only one $7 loyalty special is allowed per customer, per meal, per day.', 'error');
    return;
  }
  line.quantity += delta;
  if (line.quantity <= 0) cart = cart.filter(l => l.key !== key);
  chaseConfirmed = false;
  if (modal?.type === 'checkout') { modal = null; chaseConfirmed = false; cloudReservedRef = null; }
}

function removeLine(key) {
  cart = cart.filter(l => l.key !== key);
  chaseConfirmed = false;
  if (modal?.type === 'checkout') { modal = null; chaseConfirmed = false; cloudReservedRef = null; }
}

function openFlavorModal(item) {
  modal = { type: 'flavor', itemId: item.id };
  render();
}

function chooseFlavor(itemId, flavorName) {
  const item = findItem(state, itemId);
  if (!item) return;
  addCartItem(item, flavorName);
  modal = null;
  render();
}

function allowedViews() {
  const v = ['sale'];
  if (role === 'admin' || role === 'manager') v.push('orders', 'cards');
  if (role === 'admin') v.push('reports', 'batches', 'menu', 'settings');
  if (cloudMode && role === 'admin') v.push('staff');
  return v;
}

function isOrderTypeEnabled(type) { return !!state.settings.orderTypes[type]; }

function currentOrderType() {
  if (isOrderTypeEnabled(orderType)) return orderType;
  if (isOrderTypeEnabled('counter')) return 'counter';
  if (isOrderTypeEnabled('takeaway')) return 'takeaway';
  if (isOrderTypeEnabled('dineIn')) return 'dineIn';
  return 'counter';
}

function render() {
  if (cloudMode && !cloudUser) {
    document.getElementById('app').innerHTML = renderLoginView();
    document.getElementById('printRoot').innerHTML = '';
    return;
  }
  if (!state) return;
  if (!allowedViews().includes(view)) view = 'sale';
  orderType = currentOrderType();
  const cats = state.categories.filter(c => c.active);
  if (activeCategoryId !== 'specials' && !cats.some(c => c.id === activeCategoryId)) {
    activeCategoryId = cats[0]?.id || null;
  }
  document.getElementById('app').innerHTML = `
    ${renderHeader()}
    ${renderNav()}
    <main class="main">${renderView()}</main>
    ${renderModal()}
  `;
  const printRoot = document.getElementById('printRoot');
  const printOrder = modal?.type === 'receipt' ? getOrder(modal.orderId) : null;
  printRoot.innerHTML = printOrder ? receiptHtml(printOrder) : '';
  const focusSelector = pendingFocusSelector;
  pendingFocusSelector = null;
  if (focusSelector) {
    const target = document.querySelector(focusSelector);
    if (target) { target.focus(); if (typeof target.select === 'function') target.select(); }
  } else if (!modal && view === 'sale') {
    // USB scanners type into the focused field. Keep the loyalty scan box ready after a render
    // so scanning a card from the New sale screen works without clicking the box first.
    const active = document.activeElement;
    if (!active || active === document.body) document.getElementById('loyaltyCardInput')?.focus();
  }
}

function renderHeader() {
  const status = currentWindowLabel();
  const accountArea = cloudMode && cloudUser
    ? `<div class="role-box"><span class="demo-note">Signed in</span><strong>${esc(cloudUser.displayName || cloudUser.username || 'Staff')} · ${esc(ROLE_LABELS[role] || role)}</strong></div>
       <button type="button" class="btn outline small" data-action="cloud-signout">Sign out</button>`
    : `<div class="role-box"><span class="demo-note">Prototype role</span>
        <select id="roleSwitch" data-change="role" aria-label="Prototype role switch">
          ${DEMO_ROLES.map(r => `<option value="${r}" ${r === role ? 'selected' : ''}>${ROLE_LABELS[r]}</option>`).join('')}
        </select>
      </div>`;
  return `<header class="topbar">
    <div class="brand">
      <div class="brand-mark" aria-hidden="true"><strong>SAUNz</strong><span>SNACK SHACK</span></div>
      <div class="brand-title">
        <h1>SAUNz Snack Shack <span aria-hidden="true">·</span> POS</h1>
        <p>Counter ordering &amp; loyalty</p>
      </div>
    </div>
    <div class="top-actions">
      <div class="status-pill" title="Florida time"><span class="dot"></span>${esc(status.label)} · ${esc(status.now)} ET</div>
      ${accountArea}
    </div>
  </header>`;
}

function renderNav() {
  const count = cart.reduce((sum, l) => sum + l.quantity, 0);
  const nav = [{ key: 'sale', label: 'New sale' }];
  if (role === 'admin' || role === 'manager') nav.push({ key: 'orders', label: 'Orders & reconciliation' }, { key: 'cards', label: 'Loyalty cards' });
  if (role === 'admin') {
    nav.push({ key: 'reports', label: 'Reports' }, { key: 'batches', label: 'Card batches' });
    if (cloudMode) nav.push({ key: 'staff', label: 'Staff accounts' });
    nav.push({ key: 'menu', label: 'Menu manager' }, { key: 'settings', label: 'Settings' });
  }
  return `<nav class="main-nav" aria-label="Main navigation">
    ${nav.map(n => `<button type="button" class="nav-btn ${view === n.key ? 'active' : ''}" data-action="navigate" data-view="${n.key}">
      ${esc(n.label)}${n.key === 'sale' && count ? ` <span class="nav-count">${count}</span>` : ''}
    </button>`).join('')}
    <span class="small-note" style="margin-left:auto">${cloudMode ? 'Cloud connected · shared by all signed-in terminals' : 'Demo data is stored on this computer only.'}</span>
  </nav>`;
}

function renderLoginView() {
  return `<div class="login-shell">
    <div class="login-card">
      <div class="brand-mark" aria-hidden="true"><strong>SAUNz</strong><span>SNACK SHACK</span></div>
      <h2>Staff sign in</h2>
      <p class="small-note">Use the email and password for your Supabase staff account. Ask the Admin if you don't have one yet.</p>
      ${cloudLoginError ? `<div class="error-box" role="alert">${esc(cloudLoginError)}</div>` : ''}
      <form data-form="cloud-login" class="form-grid">
        <label class="field"><span>Email</span><input name="email" type="email" autocomplete="username" required placeholder="owner@example.com"></label>
        <label class="field"><span>Password</span><input name="password" type="password" autocomplete="current-password" required></label>
        <button type="submit" class="btn big" ${cloudLoginBusy ? 'disabled' : ''}>${cloudLoginBusy ? 'Signing in…' : 'Sign in'}</button>
      </form>
      <p class="small-note">Connected to the business cloud database. This is not the Chase password.</p>
    </div>
  </div>`;
}

function renderView() {
  if (view === 'orders') return renderOrdersView();
  if (view === 'cards') return renderCardsView();
  if (view === 'reports') return renderReportsView();
  if (view === 'staff') return renderStaffView();
  if (view === 'batches') return renderBatchesView();
  if (view === 'menu') return renderMenuManager();
  if (view === 'settings') return renderSettingsView();
  return renderSaleView();
}

function renderSaleView() {
  const cats = state.categories.filter(c => c.active);
  const cat = cats.find(c => c.id === activeCategoryId) || cats[0];
  const items = cat ? state.items.filter(i => i.active && i.categoryId === cat.id) : [];
  const w = mealWindowAt(new Date(), state.mealWindows, state.settings.timeZone);
  return `
    <div class="pos-layout">
      <section class="menu-pane" aria-label="Menu">
        <div class="section-intro">
          <div><p class="eyebrow">Tap an item to add it to the order</p><h3>Menu</h3></div>
          <p>${state.items.filter(i => i.active).length} active items</p>
        </div>
        <div class="cat-tabs" role="tablist" aria-label="Menu categories">
          <button type="button" role="tab" class="cat-tab ${activeCategoryId === 'specials' ? 'active' : ''}" data-action="select-category" data-category="specials">
            ⭐ $7 Specials <span class="cat-count">${state.specials.filter(s => s.active).length}</span>
          </button>
          ${cats.map(c => {
            const n = state.items.filter(i => i.active && i.categoryId === c.id).length;
            return `<button type="button" role="tab" class="cat-tab ${activeCategoryId === c.id ? 'active' : ''}" data-action="select-category" data-category="${esc(c.id)}">${esc(c.name)} <span class="cat-count">${n}</span></button>`;
          }).join('')}
        </div>
        ${activeCategoryId === 'specials' ? renderSpecialsMenu(w) : renderItemsMenu(items, cat)}
      </section>
      ${renderCart()}
    </div>`;
}

function renderSpecialsMenu(w) {
  const specials = state.specials.filter(s => s.active);
  if (!specials.length) return `<div class="empty-state">No loyalty specials are configured. Admin can add them in Menu manager.</div>`;
  const loy = currentLoyalty();
  const hasSpecial = cart.some(l => l.kind === 'special');
  const canAddAny = !!(loy && loy.ok && loy.usable) && w.open && !hasSpecial && (loy.canEarn || loy.canRedeemFree);
  let detail;
  if (!loy) detail = 'Scan a customer loyalty card in the order panel first. $7 specials are for active cardholders only.';
  else if (hasSpecial) detail = 'One $7 loyalty special is already in this order. Old rule: one per customer, per meal, per day.';
  else detail = loy.message;
  return `<div class="banner ${canAddAny ? 'green' : ''}" style="margin-bottom:10px">
    ${w.open ? `<strong>${esc(w.label)} special is open now.</strong>` : '<strong>No $7 special right now.</strong> Specials can only be sold inside their meal window.'}
    <span style="display:block;margin-top:3px">${esc(detail)}</span>
    <span class="small-note" style="display:block">$7 final price · no tax · no service charge · one special per meal per day</span>
  </div>
  <div class="menu-grid">
    ${specials.map(s => {
      const open = w.open && w.key === s.mealWindow;
      const freeNow = open && !hasSpecial && loy?.ok && loy.usable && loy.canRedeemFree;
      const canAdd = open && !hasSpecial && loy?.ok && loy.usable && (loy.canEarn || loy.canRedeemFree);
      return `<button type="button" class="menu-card special ${canAdd ? '' : 'unavailable'}" data-action="add-special" data-id="${esc(s.id)}" ${canAdd ? '' : 'disabled'}>
        <div><div class="item-name">${esc(s.name)}</div><div class="item-desc">${esc(s.description)}</div></div>
        <div class="price-row"><div><span class="cash-label">${esc(s.mealWindow)} · ${freeNow ? 'FREE reward' : 'final price'}</span><span class="cash-price">${freeNow ? 'FREE' : formatMoney(s.priceCents)}</span></div><span class="add-sign">+</span></div>
        ${s.componentsStatus === 'pending-admin-config' ? '<span class="mini-badge badge-amber">Recipe details editable in Admin</span>' : ''}
      </button>`;
    }).join('')}
  </div>`;
}

function renderItemsMenu(items, cat) {
  if (!items.length) return `<div class="empty-state">No active items in this category. Admin can add items in Menu manager.</div>`;
  return `<div class="section-intro" style="margin-top:2px"><div><h3>${esc(cat?.name || 'Menu')}</h3></div><p>Prices are set in Admin</p></div>
  <div class="menu-grid">
    ${items.map(item => {
      const hasFlavors = flavorsForItem(state, item).length > 0;
      const missingE = item.electronicPriceCents == null;
      return `<button type="button" class="menu-card" data-action="add-item" data-id="${esc(item.id)}">
        <div><div class="item-name">${esc(item.name)}${hasFlavors ? ' <span class="mini-badge badge-green" style="font-size:9px;padding:2px 6px">choose flavor</span>' : ''}</div>
          ${item.description ? `<div class="item-desc">${esc(item.description)}</div>` : ''}
          ${(missingE || item.priceStatus === 'pending-second-price') ? '<span class="mini-badge badge-amber" style="margin-top:5px">E-price to be added</span>' : ''}
        </div>
        <div class="price-row">
          <div><span class="cash-label">Cash</span><span class="cash-price">${item.cashPriceCents == null ? '—' : formatMoney(item.cashPriceCents)}</span>
            <span class="e-price">Zelle · Card · Cash App: ${item.electronicPriceCents == null ? 'pending' : formatMoney(item.electronicPriceCents)}</span>
          </div><span class="add-sign">+</span>
        </div>
      </button>`;
    }).join('')}
  </div>`;
}

function selectedTier() {
  try { return tierForPayment(paymentMethod, state.settings.paymentMethods); }
  catch { return 'cash'; }
}

function lineDisplayPrice(line) {
  try { return priceLineUnit(line, selectedTier()).unitPriceCents; }
  catch { return null; }
}

function tipLabel() {
  if (tipState.kind === 'none' || !state.settings.tips.enabled) return 'No tip';
  if (tipState.kind === 'percent') return `${Number(tipState.value)}% tip`;
  return `${formatMoney(Number(tipState.cents) || 0)} tip`;
}

function discountLabel() {
  if (discountState.kind === 'none') return 'Add discount';
  if (discountState.kind === 'percent') return `${Number(discountState.value)}% off`;
  return `${discountState.value ? formatMoney(Math.round(Number(discountState.value) * 100)) : '$0.00'} off`;
}

function renderLoyaltyPanel() {
  const snap = currentLoyalty();
  if (!snap || !snap.ok || !snap.usable) {
    return `<div class="loyalty-panel">
      <div class="loyalty-head"><span class="loyalty-title">Loyalty card</span><span class="small-note">Needed for $7 specials</span></div>
      <div class="loyalty-lookup">
        <input id="loyaltyCardInput" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" maxlength="24" placeholder="Scan or type 14-digit card" aria-label="Loyalty card number">
        <button type="button" class="btn small dark" data-action="lookup-loyalty">Look up</button>
      </div>
      <div class="loyalty-foot"><span class="small-note">USB scanner types the digits here.</span><button type="button" class="link-btn" data-action="open-register-loyalty">Register new card</button></div>
    </div>`;
  }
  const dots = Array.from({ length: snap.punchesRequired }, (_, i) =>
    `<span class="punch-dot ${i < snap.punches ? 'on' : ''}" title="Punch ${i + 1}">${i + 1}</span>`
  ).join('');
  const stateClass = snap.canRedeemFree ? 'green' : (snap.canEarn ? 'green' : (snap.usedThisWindow || snap.freeMealReady ? 'amber' : ''));
  return `<div class="loyalty-panel attached">
    <div class="loyalty-head">
      <span class="loyalty-title">Loyalty card <span class="mini-badge badge-green">Active</span></span>
      <button type="button" class="link-btn" data-action="remove-loyalty-card">Remove</button>
    </div>
    <div class="loyalty-member">${esc(snap.customer?.lastName || 'Customer')} <span>· phone ends ${esc(snap.customer?.phoneLast4 || '—')} · card ends ${esc(snap.number.slice(-4))}</span></div>
    <div class="loyalty-progress"><div class="punch-dots" aria-label="${snap.punches} of ${snap.punchesRequired} punches">${dots}</div><strong>${snap.punches} / ${snap.punchesRequired}</strong></div>
    <div class="loyalty-message ${stateClass}">${esc(snap.message)}</div>
  </div>`;
}

function renderCart() {
  const info = getBillInfo();
  const bill = info.bill;
  let errorMessage = info.error;
  let itemsBase = 0;
  let serviceCharge = 0;
  let tipCents = 0;
  let discountCents = 0;
  let taxCents = 0;
  let totalCents = 0;
  let taxLines = [];
  if (bill) {
    itemsBase = bill.baseOnlyCents;
    serviceCharge = bill.serviceChargeCents;
    tipCents = bill.tipCents;
    discountCents = bill.manualDiscountCents;
    taxCents = bill.taxCents;
    totalCents = bill.totalCents;
    taxLines = bill.taxLines;
  }
  let taxLabel = 'Tax';
  if (state.settings.tax.enabled) {
    if (taxLines.length === 1) taxLabel = `${taxLines[0].name} (${taxLines[0].ratePercent}%)`;
    else if (!taxLines.length) taxLabel = 'Sales tax';
    else taxLabel = 'Sales tax';
  } else taxLabel = 'Sales tax (off)';

  const types = [
    { key: 'counter', label: 'Counter' }, { key: 'takeaway', label: 'Takeaway' }, { key: 'dineIn', label: 'Dine-in' }
  ].filter(t => isOrderTypeEnabled(t.key));

  return `<aside class="cart-panel" aria-label="Current order">
    <div class="cart-head"><h3>Current order</h3><span class="mini-badge badge-green">${esc(currentOrderType() === 'dineIn' ? 'Dine-in' : currentOrderType() === 'takeaway' ? 'Takeaway' : 'Counter')}</span></div>
    <div class="order-type-row" aria-label="Order type">
      ${types.map(t => `<button type="button" class="${orderType === t.key ? 'selected' : ''}" data-action="set-order-type" data-type="${t.key}">${esc(t.label)}</button>`).join('')}
    </div>
    ${orderType === 'dineIn' && state.settings.orderTypes.tableNumber ? `<label class="field" style="margin-bottom:9px"><span>Table number</span><input id="tableNumberInput" data-change="table-number" type="text" inputmode="numeric" maxlength="12" value="${esc(tableNumber)}" placeholder="e.g. 4"></label>` : ''}
    ${renderLoyaltyPanel()}
    <div class="cart-items">
      ${cart.length ? cart.map(line => {
        const unit = lineDisplayPrice(line);
        const lineTotal = line.kind === 'special'
          ? line.specialPriceCents * line.quantity
          : (unit == null ? null : unit * line.quantity);
        return `<div class="cart-line">
          <div>
            <div class="cl-name">${esc(line.name)}</div>
            ${line.option ? `<span class="cl-option">${esc(line.option)}</span>` : ''}
            <div class="qty-row">
              <button type="button" class="qty-btn" aria-label="Decrease ${esc(line.name)}" data-action="qty-minus" data-key="${esc(line.key)}">−</button>
              <span class="qty-value">${line.quantity}</span>
              <button type="button" class="qty-btn" aria-label="Increase ${esc(line.name)}" data-action="qty-plus" data-key="${esc(line.key)}">+</button>
              <button type="button" class="link-btn" data-action="remove-line" data-key="${esc(line.key)}">Remove</button>
            </div>
          </div>
          <div class="cl-price">${lineTotal == null ? '—' : formatMoney(lineTotal)}${unit != null && line.quantity > 1 ? `<span class="cl-unit">${formatMoney(unit)} each</span>` : ''}</div>
        </div>`;
      }).join('') : `<div class="cart-empty">Your cart is empty.<br>Tap items from the menu to begin.</div>`}
    </div>
    ${errorMessage ? `<div class="error-box">${esc(errorMessage)}<br><strong>Switch to Cash or ask Admin to set the missing electronic price.</strong></div>` : ''}
    <div class="payment-title">Payment method</div>
    <div class="pay-grid">
      ${Object.entries(state.settings.paymentMethods).map(([key, m]) => `<button type="button" class="pay-btn ${paymentMethod === key ? 'selected' : ''}" data-action="select-payment" data-method="${esc(key)}">${esc(m.label)}</button>`).join('')}
    </div>
    <p class="pay-hint">${paymentMethod === 'cash' ? 'Cash price applies.' : 'The higher electronic price applies; it includes the non-cash service charge.'}</p>
    <div class="adjust-row">
      <button type="button" class="soft-btn gold" data-action="open-tip">Tip: ${esc(tipLabel())}</button>
      <button type="button" class="soft-btn" data-action="open-discount" ${state.settings.discounts.enabled ? '' : 'disabled'}>${esc(discountLabel())}</button>
    </div>
    <div class="totals">
      <div class="total-row"><span>Items (Cash menu value)</span><span class="val">${formatMoney(itemsBase)}</span></div>
      ${serviceCharge ? `<div class="total-row"><span>Non-cash service charge</span><span class="val">${formatMoney(serviceCharge)}</span></div>` : ''}
      ${discountCents ? `<div class="total-row"><span>Manual discount</span><span class="val">−${formatMoney(discountCents)}</span></div>` : ''}
      <div class="total-row subtle"><span>${esc(taxLabel)}${state.settings.tax.enabled && state.settings.tax.rates.standard.ratePercent === 0 ? ' · not configured' : ''}</span><span class="val">${formatMoney(taxCents)}</span></div>
      ${tipCents ? `<div class="total-row"><span>Tip</span><span class="val">${formatMoney(tipCents)}</span></div>` : ''}
      <div class="total-row grand"><span>Total</span><span class="val">${formatMoney(totalCents)}</span></div>
    </div>
    <div class="cart-actions">
      <button type="button" class="btn big full" data-action="open-checkout" ${(!bill || errorMessage || !cart.length) ? 'disabled' : ''}>Charge ${formatMoney(totalCents)} in Chase →</button>
    </div>
    <div class="cart-foot-links"><span>Menu editable by Admin</span>${cart.length ? `<button type="button" class="link-btn" data-action="clear-cart">Clear order</button>` : ''}</div>
  </aside>`;
}

/* ------------------------------- modals ------------------------------- */

function modalFrame(title, subtitle, body, wide = false) {
  return `<div class="modal-backdrop" data-action="modal-backdrop">
    <div class="modal-card ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-head"><div><h3>${esc(title)}</h3>${subtitle ? `<p>${esc(subtitle)}</p>` : ''}</div>
        <button type="button" class="x-btn" aria-label="Close" data-action="close-modal">×</button></div>
      <div class="modal-body">${body}</div>
    </div>
  </div>`;
}

function renderModal() {
  if (!modal) return '';
  switch (modal.type) {
    case 'flavor': return renderFlavorModal();
    case 'register-loyalty': return renderRegisterLoyaltyModal();
    case 'checkout': return renderCheckoutModal();
    case 'receipt': return renderReceiptModal();
    case 'tip': return renderTipModal();
    case 'discount': return renderDiscountModal();
    case 'refund': return renderRefundModal();
    case 'replace-card': return renderReplaceCardModal();
    case 'batch-print': return renderBatchPrintModal();
    case 'reset-test-data': return renderResetTestDataModal();
    case 'item': return renderItemModal();
    case 'category': return renderCategoryModal();
    case 'flavor-edit': return renderFlavorEditModal();
    case 'special': return renderSpecialModal();
    default: return '';
  }
}

function renderFlavorModal() {
  const item = findItem(state, modal.itemId);
  if (!item) return '';
  const options = flavorsForItem(state, item);
  return modalFrame(`Choose a flavor`, item.name,
    `<div class="flavor-grid">${options.map(o => `<button type="button" class="flavor-btn" data-action="choose-flavor" data-item-id="${esc(item.id)}" data-flavor="${esc(o.name)}">${esc(o.name)}</button>`).join('')}</div>
     <div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Cancel</button></div>`);
}

function renderRegisterLoyaltyModal() {
  return modalFrame('Register a loyalty card', 'The card must be an Unissued stock card. Only the last name and the last 4 digits of the phone are stored.',
    `<form data-form="register-loyalty" class="form-grid">
      <label class="field"><span>14-digit card number</span><input id="registerCardInput" name="cardNumber" type="text" inputmode="numeric" autocomplete="off" required maxlength="24" value="${esc(modal.cardNumber || '')}" placeholder="Scan the new card or type its 14 digits"></label>
      <div class="form-row-2">
        <label class="field"><span>Customer last name</span><input id="registerLastNameInput" name="lastName" type="text" autocomplete="off" maxlength="40" required placeholder="e.g. Smith"></label>
        <label class="field"><span>Last 4 digits of phone</span><input id="registerPhoneInput" name="phoneLast4" type="text" inputmode="numeric" autocomplete="off" maxlength="4" required placeholder="1234"></label>
      </div>
      <p class="small-note">If this person already has an Active card, the app will warn you and ask before issuing another card. A duplicate override is recorded in the audit history.</p>
      <div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Cancel</button><button type="submit" class="btn">Register and activate card</button></div>
    </form>`);
}

function renderCheckoutModal() {
  const info = getBillInfo();
  if (!info.bill) return modalFrame('Cannot take payment', '', `<div class="error-box">${esc(info.error || 'The bill could not be calculated.')}</div><div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Back to order</button></div>`);
  const bill = info.bill;
  if (bill.totalCents === 0) {
    const hasFree = cart.some(l => l.loyalty?.mode === 'free');
    return modalFrame(hasFree ? 'Serve FREE meal' : 'No payment due', 'Do not enter this order in Chase. No money is being charged.',
      `<div class="checkout-total"><div><div class="ct-label">Total due</div><div class="ct-value">$0.00</div></div><div><div class="ct-label" style="text-align:right">Payment</div><div class="ref-chip" style="font-size:17px;letter-spacing:0">NO CHARGE</div></div></div>
      <div class="banner green">${hasFree ? 'This order is covered by a FREE meal reward.' : 'The discount covers this order in full.'} No Chase payment or Reference Code is needed.</div>
      <label class="checkout-check"><input type="checkbox" data-change="chase-confirmed" id="chaseConfirmed" ${chaseConfirmed ? 'checked' : ''}> ${hasFree ? 'Confirm the FREE meal is being served now.' : 'Confirm this $0 order.'}</label>
      <div class="modal-actions">
        <button type="button" class="btn outline" data-action="close-modal">Cancel</button>
        <button type="button" class="btn" data-action="mark-paid" ${chaseConfirmed ? '' : 'disabled'}>${hasFree ? 'Serve FREE meal — record $0' : 'Record $0 order'}</button>
      </div>`);
  }
  const pm = state.settings.paymentMethods[paymentMethod];
  const ref = String(getNextRef());
  const methodHint = paymentMethod === 'cash'
    ? 'In Chase POS choose <strong>Cash</strong> as the payment method.'
    : paymentMethod === 'card'
      ? 'In Chase POS take the card payment with your card reader or Tap to Pay.'
      : `In Chase POS choose <strong>Other</strong> and use the label “${esc(pm.label)}” in your notes.`;
  return modalFrame('Record payment in Chase', 'Only mark this sale paid after Chase says Approved.',
    `<div class="checkout-total"><div><div class="ct-label">Amount to enter in Chase</div><div class="ct-value">${formatMoney(bill.totalCents)}</div></div><div><div class="ct-label" style="text-align:right">Reference Code</div><div class="ref-chip">${esc(ref)}</div></div></div>
    <div class="checkout-steps">
      <div class="checkout-step"><div>Open <strong>Chase POS → New Sale → Quick Sale</strong> and enter <strong>${formatMoney(bill.totalCents)}</strong>.</div></div>
      <div class="checkout-step"><div>Open <strong>Cart</strong>, enter Reference Code <strong>${esc(ref)}</strong>, and choose <strong>${esc(pm.chaseLabel)}</strong>.</div></div>
      <div class="checkout-step"><div>${methodHint} Tax, tip and discount in Chase must stay OFF; the amount you typed already includes them.</div></div>
      <div class="checkout-step"><div>Once Chase shows Approved, tick the box below and record the sale.</div></div>
    </div>
    <label class="checkout-check"><input type="checkbox" data-change="chase-confirmed" id="chaseConfirmed" ${chaseConfirmed ? 'checked' : ''}> Chase shows Approved / payment received for ${formatMoney(bill.totalCents)} with Reference ${esc(ref)}.</label>
    <div class="modal-actions">
      <button type="button" class="btn outline" data-action="close-modal">Cancel</button>
      <button type="button" class="btn" data-action="mark-paid" ${chaseConfirmed ? '' : 'disabled'}>Chase approved — record paid</button>
    </div>`);
}

function renderTipModal() {
  const method = paymentMethod;
  if (!state.settings.tips.enabled) {
    return modalFrame('Tips are off', '', `<div class="banner">Admin has turned tips off in Settings.</div><div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Close</button></div>`);
  }
  let base = 0;
  try {
    const b = calculateBill({ lines: cart, paymentMethod: method, settings: state.settings });
    const d = getDiscountCents(b.subtotalCents);
    base = b.subtotalCents - d;
  } catch { base = 0; }
  const presets = state.settings.tips.presets || [];
  const selected = tipState.kind === 'none' ? 'none' : tipState.kind === 'percent' ? `p${Number(tipState.value)}` : tipState.kind === 'custom' ? 'custom' : `custom`;
  return modalFrame('Add an optional tip', 'Tip is added after tax. Chase tips stay OFF.',
    `<div class="flavor-grid">
      <button type="button" class="flavor-btn" data-action="set-tip" data-kind="none">No tip</button>
      ${presets.map(p => `<button type="button" class="flavor-btn" data-action="set-tip" data-kind="percent" data-value="${Number(p)}">${Number(p)}% · ${formatMoney(Math.round(base * Number(p) / 100))}</button>`).join('')}
    </div>
    ${state.settings.tips.allowCustom ? `<form data-form="custom-tip" style="margin-top:11px"><label class="field"><span>Custom tip amount ($)</span><input name="amount" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00" value="${tipState.kind === 'fixed' ? esc(centsToInput(tipState.cents)) : ''}"></label><div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Cancel</button><button type="submit" class="btn">Use custom tip</button></div></form>` : `<div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Cancel</button></div>`}`,
    false);
}

function renderDiscountModal() {
  if (!state.settings.discounts.enabled) return '';
  const allowed = role === 'admin' || role === 'manager' || state.settings.discounts.cashierCanApply;
  if (!allowed) {
    return modalFrame('Manager approval needed', '', `<div class="banner">A Cashier cannot apply a manual discount in this prototype. Switch to Manager or Admin.</div><div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Close</button></div>`);
  }
  const d = state.settings.discounts;
  let percent = '', fixed = '';
  if (discountState.kind === 'percent') percent = discountState.value;
  if (discountState.kind === 'fixed') fixed = discountState.value;
  return modalFrame('Manual discount', 'Optional. Applied before tax. This is not the automatic loyalty discount.',
    `<form data-form="discount" class="form-grid">
      ${d.allowPercent ? `<label class="field"><span>Discount percent (%)</span><input name="percent" type="number" min="0" max="100" step="0.01" inputmode="decimal" value="${esc(percent)}" placeholder="e.g. 10"></label>` : ''}
      ${d.allowFixed ? `<label class="field"><span>Or fixed discount amount ($)</span><input name="fixed" type="number" min="0" step="0.01" inputmode="decimal" value="${esc(fixed)}" placeholder="e.g. 2.00"></label>` : ''}
      <div class="modal-actions"><button type="button" class="soft-btn" data-action="clear-discount">Remove discount</button><span style="flex:1"></span><button type="button" class="btn outline" data-action="close-modal">Cancel</button><button type="submit" class="btn">Apply discount</button></div>
    </form>`);
}

function renderRefundModal() {
  const o = getOrder(modal.orderId);
  if (!o) return '';
  if (role !== 'admin' && role !== 'manager') {
    return modalFrame('Manager approval needed', '', `<div class="banner">Only a Manager or Admin can refund a sale.</div><div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Close</button></div>`);
  }
  if (o.status === 'refunded') {
    return modalFrame('Already refunded', '', `<div class="banner">This sale was already fully refunded.</div><div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Close</button></div>`);
  }
  const txn = state.loyaltyTransactions.find(t => t.orderId === o.id && t.status === 'completed');
  let loyaltyEffect = 'No loyalty change: this order has no completed loyalty transaction.';
  if (txn?.type === 'special') loyaltyEffect = `Remove 1 punch from the card ending ${txn.cardNumber.slice(-4)} and free this meal slot again.`;
  if (txn?.type === 'free') loyaltyEffect = `Mark the card ending ${txn.cardNumber.slice(-4)} Active again. Its punch count does not change.`;
  const needsChase = o.chaseEntryRequired !== false;
  return modalFrame('Refund full sale', 'Same-day full-sale refund only. Partial refunds are not available.',
    `<div class="checkout-total"><div><div class="ct-label">Full sale total</div><div class="ct-value">${formatMoney(o.totalCents)}</div></div><div><div class="ct-label" style="text-align:right">Order / Ref</div><div class="ref-chip" style="font-size:17px;letter-spacing:0">${esc(o.refCode)}</div></div></div>
    <div class="banner red"><strong>Chase first:</strong> ${needsChase ? `refund/void the full ${formatMoney(o.totalCents)} transaction in Chase POS using reference ${esc(o.refCode)}.` : 'This was a $0 FREE meal; no Chase refund is needed.'}</div>
    <p class="small-note" style="margin-top:8px"><strong>Loyalty effect:</strong> ${esc(loyaltyEffect)}</p>
    <form data-form="refund" class="form-grid" style="margin-top:11px">
      <input type="hidden" name="orderId" value="${esc(o.id)}">
      <label class="field"><span>Reason (3 to 100 characters)</span><input name="reason" type="text" required minlength="3" maxlength="100" autocomplete="off" placeholder="e.g. Customer changed their mind"></label>
      <label class="check-row"><input type="checkbox" data-change="chase-confirmed" ${chaseConfirmed ? 'checked' : ''}> ${needsChase ? `I completed the full refund/void in Chase for ${formatMoney(o.totalCents)} (Ref ${esc(o.refCode)}).` : 'I confirm this full FREE-meal order should be voided.'}</label>
      <div class="modal-actions">
        <button type="button" class="btn outline" data-action="close-modal">Cancel</button>
        <button type="submit" class="btn">Record full refund</button>
      </div>
    </form>`);
}

function renderReplaceCardModal() {
  const oldCard = state.cards.find(c => c.number === modal.oldCardNumber);
  if (!oldCard) return '';
  if (oldCard.status !== 'Active') {
    return modalFrame('Replacement not allowed', '', `<div class="banner">Only an Active card can be replaced. This card is ${esc(oldCard.status)}.</div><div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Close</button></div>`);
  }
  const customer = state.customers.find(c => c.id === oldCard.customerId);
  const unissued = state.cards.filter(c => c.status === 'Unissued').length;
  return modalFrame('Mark card lost & replace', 'The old card will stop working immediately. The replacement keeps the same customer and punch balance.',
    `<div class="banner" style="margin-bottom:10px"><strong>Old card:</strong> ending ${esc(oldCard.number.slice(-4))} · ${esc(customer?.lastName || 'Customer')} · ${Number(oldCard.punchCount) || 0} punches · Active</div>
    <form data-form="replace-card" class="form-grid">
      <input type="hidden" name="oldCardNumber" value="${esc(oldCard.number)}">
      <label class="field"><span>New Unissued card number</span><input name="newCardNumber" type="text" inputmode="numeric" autocomplete="off" required maxlength="24" placeholder="Scan the new stock card or type its 14 digits"></label>
      <p class="small-note">${unissued} Unissued stock cards are currently available. The card number must be 14 digits with a valid check digit. The same card cannot be used twice.</p>
      <label class="check-row"><input type="checkbox" name="confirmed" required> I confirm the old card is lost and the new card has been handed to the customer.</label>
      <div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Cancel</button><button type="submit" class="btn">Mark lost &amp; activate replacement</button></div>
    </form>`);
}

function renderReceiptModal() {
  const order = getOrder(modal.orderId);
  if (!order) return modalFrame('Receipt not found', '', `<div class="modal-actions"><button type="button" class="btn" data-action="close-modal">Close</button></div>`);
  return modalFrame(order.status === 'refunded' ? 'Refunded receipt copy' : 'Customer receipt', `${esc(order.refCode)} · ${formatEtTime(order.createdAt, true)} ET`,
    `${receiptHtml(order)}
     <div class="print-actions">
       <button type="button" class="btn gold" data-action="print-receipt">Print customer receipt</button>
       <button type="button" class="btn outline" data-action="close-modal">Back to POS</button>
     </div>`);
}

/* -------------------------- orders / reconciliation -------------------------- */

function renderOrdersView() {
  const orders = [...getTodayOrders()].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const liveOrders = orders.filter(o => o.status !== 'refunded');
  const totals = liveOrders.reduce((a, o) => {
    a.count++;
    a.total += o.totalCents;
    a.tax += o.taxCents;
    a.tips += o.tipCents;
    if (o.tier === 'cash') a.cash += o.totalCents; else a.electronic += o.totalCents;
    a.reconciled += o.reconciled ? 1 : 0;
    a.toReconcile += o.reconciled ? 0 : 1;
    return a;
  }, { count: 0, total: 0, tax: 0, tips: 0, cash: 0, electronic: 0, reconciled: 0, toReconcile: 0 });
  const refundedOrders = orders.filter(o => o.status === 'refunded');
  const refundedTotalCents = refundedOrders.reduce((sum, o) => sum + o.totalCents, 0);

  return `<div class="view-head">
    <div><p class="eyebrow">Today · ${esc(getEtDateKey())} (Florida)</p><h2>Orders &amp; Chase reconciliation</h2><p>Match each sale to Chase using its short Reference Code.</p></div>
    <div class="toolbar"><span class="mini-badge badge-amber">${totals.toReconcile} still to reconcile</span></div>
  </div>
  <div class="stat-grid" style="margin-bottom:14px">
    <div class="stat"><div class="stat-value">${totals.count}</div><div class="stat-label">Paid orders today</div></div>
    <div class="stat"><div class="stat-value">${formatMoney(totals.total)}</div><div class="stat-label">Total collected (app)</div></div>
    <div class="stat"><div class="stat-value">${formatMoney(totals.electronic)}</div><div class="stat-label">Card / Zelle / Cash App</div></div>
    <div class="stat"><div class="stat-value">${formatMoney(totals.cash)}</div><div class="stat-label">Cash</div></div>
    <div class="stat"><div class="stat-value">${formatMoney(totals.tips)}</div><div class="stat-label">Tips</div></div>
    <div class="stat"><div class="stat-value">${refundedOrders.length} · ${formatMoney(refundedTotalCents)}</div><div class="stat-label">Refunded today (full sale)</div></div>
  </div>
  <div class="panel">
    <div class="section-title"><h4>Today's paid orders</h4><span class="small-note">Chase Activity is checked manually; the app cannot read Chase automatically.</span></div>
    ${orders.length ? `<div class="table-scroll"><table class="data-table">
      <thead><tr><th>Time</th><th>Ref</th><th>Payment</th><th>Loyalty</th><th>Cashier</th><th>Total</th><th>Reconciled</th><th></th></tr></thead>
      <tbody>${orders.map(o => {
        const isRefunded = o.status === 'refunded';
        return `<tr style="${isRefunded ? 'opacity:.62' : ''}">
        <td>${esc(formatEtTime(o.createdAt))}</td>
        <td><strong>${esc(o.refCode)}</strong>${o.chaseEntryRequired === false ? '<div class="small-note">no Chase entry</div>' : ''}</td>
        <td>${esc(o.paymentLabel)}${isRefunded ? `<div class="small-note">Refunded · ${esc(o.refundedBy || 'Manager')}</div>` : ''}</td>
        <td>${o.loyalty ? `<span class="mini-badge ${o.loyalty.type === 'free' ? 'badge-green' : 'badge-amber'}">${o.loyalty.type === 'free' ? 'FREE meal' : '+1 punch'} · ••${esc(o.loyalty.cardEnding)}${o.loyalty.reversed ? ' · reversed' : ''}</span>` : '<span class="muted">—</span>'}</td>
        <td>${esc(o.cashier)}</td>
        <td><strong>${formatMoney(o.totalCents)}</strong></td>
        <td>${isRefunded ? '<span class="mini-badge badge-red">Refunded</span>' : (o.chaseEntryRequired === false ? '<span class="mini-badge badge-green">No Chase charge</span>' : `<label class="check-row"><input type="checkbox" data-change="reconcile" data-order-id="${esc(o.id)}" ${o.reconciled ? 'checked' : ''}> ${o.reconciled ? 'Matched' : 'Check Chase'}</label>`)}</td>
        <td style="white-space:nowrap"><button type="button" class="btn outline small" data-action="view-receipt" data-order-id="${esc(o.id)}">Receipt</button>${isRefunded ? '' : ` <button type="button" class="btn small" data-action="open-refund" data-order-id="${esc(o.id)}">Refund</button>`}</td>
      </tr>`;
      }).join('')}</tbody>
    </table></div>` : `<div class="empty-state">No paid orders recorded today yet. Complete a sale from the New sale tab to see it here.</div>`}
  </div>
  <div class="banner" style="margin-top:14px"><strong>End-of-shift check:</strong> in Chase POS open Activity/Reports, confirm each Reference Code and amount, then tick its box here. Compare the total collected in the app against Chase before closing. Cash / Other payments must be recorded in Chase too.<br><strong>Refunds:</strong> same-day full sale only. Process the refund/void in Chase separately first, then record it here. Partial refunds are not enabled.</div>`;
}

/* ----------------------------- loyalty cards ----------------------------- */

function renderCardsView() {
  const counts = state.cards.reduce((a, c) => { a[c.status] = (a[c.status] || 0) + 1; return a; }, {});
  let resultHtml = `<div class="empty-state">Search by the customer's last name and the last 4 digits of their phone to see their cards.</div>`;
  if (cardLookup.searched) {
    const wanted = cleanLastName(cardLookup.lastName).toLowerCase();
    const ids = new Set(state.customers.filter(c => c.lastName.toLowerCase() === wanted && c.phoneLast4 === cardLookup.phoneLast4).map(c => c.id));
    const cards = state.cards.filter(c => c.customerId && ids.has(c.customerId)).slice().reverse();
    resultHtml = cards.length ? `<div class="table-scroll"><table class="data-table">
      <thead><tr><th>Card ending</th><th>Status</th><th>Punches</th><th>Issued</th><th>Note</th><th></th></tr></thead>
      <tbody>${cards.map(c => {
        const badge = c.status === 'Active' ? 'badge-green' : c.status === 'Lost' ? 'badge-red' : c.status === 'Completed' ? 'badge-amber' : 'badge-amber';
        return `<tr>
          <td><strong>•••• ${esc(c.number.slice(-4))}</strong><div class="small-note">${esc(c.number.slice(0, 4))} •••• •••• ${esc(c.number.slice(-4))}</div></td>
          <td><span class="mini-badge ${badge}">${esc(c.status)}</span></td>
          <td>${Number(c.punchCount) || 0} / ${state.settings.loyalty.punchesRequired}</td>
          <td>${c.issuedAt ? esc(formatEtTime(c.issuedAt, true)) : '<span class="muted">—</span>'}</td>
          <td>${c.status === 'Lost' && c.replacedByCardNumber ? `Replaced by ••${esc(c.replacedByCardNumber.slice(-4))}` : c.replacedFromCardNumber ? `Replaced ••${esc(c.replacedFromCardNumber.slice(-4))}` : '<span class="muted">—</span>'}</td>
          <td style="white-space:nowrap">${c.status === 'Active' ? `<button type="button" class="btn outline small" data-action="open-replace" data-card-number="${esc(c.number)}">Mark lost &amp; replace</button>` : ''}</td>
        </tr>`;
      }).join('')}</tbody>
    </table></div>` : `<div class="banner">No cards found for that last name and phone ending.</div>`;
  }
  return `<div class="view-head">
    <div><p class="eyebrow">Manager / Admin · customer card service</p><h2>Loyalty cards</h2><p>Find a customer's cards, replace a lost Active card and see their punch balance.</p></div>
  </div>
  <div class="stat-grid" style="margin-bottom:14px">
    <div class="stat"><div class="stat-value">${counts.Active || 0}</div><div class="stat-label">Active cards</div></div>
    <div class="stat"><div class="stat-value">${counts.Unissued || 0}</div><div class="stat-label">Unissued stock</div></div>
    <div class="stat"><div class="stat-value">${counts.Completed || 0}</div><div class="stat-label">Completed cards</div></div>
    <div class="stat"><div class="stat-value">${counts.Lost || 0}</div><div class="stat-label">Lost cards</div></div>
  </div>
  <section class="panel">
    <div class="section-title"><h4>Find a customer's cards</h4><span class="small-note">Matches the customer's last name and phone last 4 digits.</span></div>
    <form data-form="card-search" class="form-row-2" style="align-items:end">
      <label class="field"><span>Last name</span><input name="lastName" type="text" required maxlength="40" autocomplete="off" value="${esc(cardLookup.lastName)}" placeholder="e.g. Demo Active"></label>
      <label class="field"><span>Last 4 digits of phone</span><input name="phoneLast4" type="text" required inputmode="numeric" pattern="[0-9]{4}" maxlength="4" value="${esc(cardLookup.phoneLast4)}" placeholder="1111"></label>
      <div><button type="submit" class="btn">Find cards</button></div>
    </form>
    <div style="margin-top:12px">${resultHtml}</div>
  </section>
  <div class="banner" style="margin-top:12px"><strong>Lost-card rule:</strong> the old Active card becomes Lost and stops working. The replacement Unissued card keeps the same customer and exact punch balance, so today's meal-window limit follows the customer. A Completed or Lost card cannot be replaced here.${cloudMode ? '' : ' Demo customers you can search: <strong>Demo Active / 1111</strong>, <strong>Demo Nine / 2222</strong>, <strong>Demo Free / 3333</strong>.'}</div>`;
}

/* ------------------------------- reports ------------------------------- */

function defaultReportRange() {
  const to = getEtDateKey();
  return { from: addDaysDateKey(to, -6), to };
}

function csvCell(value) {
  const s = String(value ?? '');
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function downloadCsvFile(filename, rows) {
  const csv = rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
  triggerBlobDownload(new Blob([csv], { type: 'text/csv;charset=utf-8' }), filename);
}

function renderReportsView() {
  const fallback = defaultReportRange();
  const from = reportState.from || fallback.from;
  const to = reportState.to || fallback.to;
  const r = reportState.loaded ? buildReport({ orders: reportState.orders, loyaltyTransactions: reportState.loyaltyTransactions, replacements: reportState.replacements, from, to }) : null;
  const none = cols => `<tr><td colspan="${cols}" class="muted">None in this period.</td></tr>`;
  const error = reportState.error ? `<div class="error-box" role="alert">${esc(reportState.error)}</div>` : '';
  const loading = reportState.loading ? '<span class="mini-badge badge-amber">Loading report…</span>' : '';
  let reportArea = `<div class="empty-state">Choose a date range and press <strong>Show report</strong>.</div>`;
  if (r) {
    const t = r.totals;
    const dayRows = r.byDay.map(d => `<tr><td>${esc(d.date)}</td><td>${d.orders}</td><td>${formatMoney(d.salesCents)}</td><td>${formatMoney(d.tipsCents)}</td><td>${d.specials}</td><td>${d.free}</td><td>${d.refundCount} · ${formatMoney(d.refundCents)}</td></tr>`).join('');
    const cashierRows = r.byCashier.map(c => `<tr><td>${esc(c.cashier)}</td><td>${c.orders}</td><td>${formatMoney(c.salesCents)}</td><td>${formatMoney(c.tipsCents)}</td><td>${c.specials}</td><td>${c.free}</td><td>${c.refundCount} · ${formatMoney(c.refundCents)}</td></tr>`).join('');
    const paymentRows = r.byPayment.map(p => `<tr><td>${esc(p.label)}</td><td>${p.orders}</td><td>${formatMoney(p.salesCents)}</td></tr>`).join('');
    const refundRows = r.refundedOrders.map(o => `<tr><td>${esc(o.refundedAt ? formatEtTime(o.refundedAt, true) : '—')}</td><td><strong>${esc(o.refCode)}</strong></td><td>${esc(o.paymentLabel || '')}</td><td>${formatMoney(o.totalCents)}</td><td>${esc(o.cashier || '')}</td><td>${esc(o.refundedBy || '')}</td><td>${esc(o.refundReason || '')}</td></tr>`).join('');
    const replRows = reportState.replacements.map(x => `<tr><td>${x.issuedAt ? esc(formatEtTime(x.issuedAt, true)) : '—'}</td><td>${esc(x.issuedBy || '')}</td><td>••${esc(String(x.oldCard || '').slice(-4))}</td><td>••${esc(String(x.newCard || '').slice(-4))}</td></tr>`).join('');
    reportArea = `
      ${error}
      <div class="stat-grid" style="margin-bottom:14px">
        <div class="stat"><div class="stat-value">${formatMoney(t.salesCents)}</div><div class="stat-label">Sales collected (paid, net of refunds)</div></div>
        <div class="stat"><div class="stat-value">${t.paidOrders}</div><div class="stat-label">Paid orders</div></div>
        <div class="stat"><div class="stat-value">${formatMoney(t.averageTicketCents)}</div><div class="stat-label">Average ticket</div></div>
        <div class="stat"><div class="stat-value">${formatMoney(t.tipsCents)}</div><div class="stat-label">Tips</div></div>
        <div class="stat"><div class="stat-value">${formatMoney(t.taxCents)}</div><div class="stat-label">Tax collected</div></div>
        <div class="stat"><div class="stat-value">${formatMoney(t.cashCents)}</div><div class="stat-label">Cash sales</div></div>
        <div class="stat"><div class="stat-value">${formatMoney(t.electronicCents)}</div><div class="stat-label">Electronic sales</div></div>
        <div class="stat"><div class="stat-value">${t.refundCount} · ${formatMoney(t.refundCents)}</div><div class="stat-label">Refunded orders / amount</div></div>
        <div class="stat"><div class="stat-value">${t.specials}</div><div class="stat-label">$7 specials sold</div></div>
        <div class="stat"><div class="stat-value">${t.free}</div><div class="stat-label">Free meals served</div></div>
      </div>
      <div class="banner" style="margin-bottom:12px"><strong>By meal window (specials only):</strong> Breakfast ${r.byWindow.breakfast} · Lunch ${r.byWindow.lunch} · Dinner ${r.byWindow.dinner}</div>
      <section class="panel" style="margin-bottom:12px">
        <div class="section-title"><h4>By day</h4><span class="small-note">Newest day first · refunds shown separately</span></div>
        <div class="table-scroll"><table class="data-table"><thead><tr><th>Date</th><th>Paid orders</th><th>Sales</th><th>Tips</th><th>$7 specials</th><th>Free meals</th><th>Refunds</th></tr></thead><tbody>${dayRows || none(7)}</tbody></table></div>
      </section>
      <section class="panel" style="margin-bottom:12px">
        <div class="section-title"><h4>By cashier</h4></div>
        <div class="table-scroll"><table class="data-table"><thead><tr><th>Cashier</th><th>Paid orders</th><th>Sales</th><th>Tips</th><th>$7 specials</th><th>Free meals</th><th>Refunds</th></tr></thead><tbody>${cashierRows || none(7)}</tbody></table></div>
      </section>
      <section class="panel" style="margin-bottom:12px">
        <div class="section-title"><h4>By payment method</h4></div>
        <div class="table-scroll"><table class="data-table"><thead><tr><th>Payment</th><th>Paid orders</th><th>Sales</th></tr></thead><tbody>${paymentRows || none(3)}</tbody></table></div>
      </section>
      <section class="panel" style="margin-bottom:12px">
        <div class="section-title"><h4>Refunded orders</h4><span class="small-note">Same-day full refunds recorded by Admin/Manager</span></div>
        <div class="table-scroll"><table class="data-table"><thead><tr><th>Refunded</th><th>Ref</th><th>Payment</th><th>Amount</th><th>Cashier</th><th>Refunded by</th><th>Reason</th></tr></thead><tbody>${refundRows || none(7)}</tbody></table></div>
      </section>
      <section class="panel" style="margin-bottom:12px">
        <div class="section-title"><h4>Lost-card replacements</h4></div>
        <div class="table-scroll"><table class="data-table"><thead><tr><th>Time</th><th>By</th><th>Old card</th><th>New card</th></tr></thead><tbody>${replRows || none(4)}</tbody></table></div>
      </section>`;
  } else if (reportState.loading) {
    reportArea = `<div class="panel"><div class="empty-state">Loading report…</div></div>`;
  } else if (reportState.error) {
    reportArea = error;
  }

  const cardCounts = state.cards.reduce((a, c) => { a[c.status] = (a[c.status] || 0) + 1; return a; }, {});
  const batches = batchSummaries(state.cards);
  const cardReport = `<div class="stat-grid" style="margin-bottom:12px">
      <div class="stat"><div class="stat-value">${cardCounts.Active || 0}</div><div class="stat-label">Active cards</div></div>
      <div class="stat"><div class="stat-value">${cardCounts.Unissued || 0}</div><div class="stat-label">Unissued stock</div></div>
      <div class="stat"><div class="stat-value">${cardCounts.Completed || 0}</div><div class="stat-label">Completed cards</div></div>
      <div class="stat"><div class="stat-value">${cardCounts.Lost || 0}</div><div class="stat-label">Lost cards</div></div>
      <div class="stat"><div class="stat-value">${batches.length}</div><div class="stat-label">Card batches</div></div>
    </div>
    <p class="small-note">Current card-stock snapshot (all time). Use <strong>Loyalty cards</strong> for customer lookup/replacement and <strong>Card batches</strong> for print-ready ZIPs. Export all cards for a spreadsheet backup.</p>`;

  return `<div class="view-head">
    <div><p class="eyebrow">Admin only · Florida dates</p><h2>Sales &amp; card reports</h2><p>Date-range sales reports and the current loyalty card stock report.</p></div>
    <div class="toolbar"><button type="button" class="btn outline small" data-action="export-report-csv" ${r ? '' : 'disabled'}>Export sales CSV</button><button type="button" class="btn outline small" data-action="export-cards-csv">Export all cards CSV</button></div>
  </div>
  <section class="panel" style="margin-bottom:14px">
    <div class="section-title"><h4>Date range (Florida time)</h4>${loading}</div>
    <div class="toolbar" style="margin-bottom:10px">
      <button type="button" class="btn outline small" data-action="report-preset" data-preset="today">Today</button>
      <button type="button" class="btn outline small" data-action="report-preset" data-preset="7">Last 7 days</button>
      <button type="button" class="btn outline small" data-action="report-preset" data-preset="30">Last 30 days</button>
    </div>
    <form data-form="report-range" class="form-row-2" style="align-items:end">
      <label class="field"><span>From</span><input type="date" name="from" value="${esc(from)}" required></label>
      <label class="field"><span>To</span><input type="date" name="to" value="${esc(to)}" required></label>
      <div><button type="submit" class="btn" ${reportState.loading ? 'disabled' : ''}>Show report</button></div>
    </form>
    <p class="small-note" style="margin-top:8px">Maximum 92 days per report. Example: last 30 days includes today and the previous 29 days.</p>
  </section>
  ${reportArea}
  <section class="panel" style="margin-top:14px">
    <div class="section-title"><h4>Card report — current stock</h4><span class="small-note">All-time snapshot</span></div>
    ${cardReport}
  </section>`;
}

function reportRangeFromOptions(options = {}) {
  const today = getEtDateKey();
  if (options.preset === 'today') return { from: today, to: today };
  if (options.preset === '7' || options.preset === '30') {
    return { from: addDaysDateKey(today, -(Number(options.preset) - 1)), to: today };
  }
  const from = String(options.from || '').trim();
  const to = String(options.to || '').trim();
  const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
  if (!validDate(from) || !validDate(to)) throw new Error('Please choose valid From and To dates.');
  if (from > to) throw new Error('The start date must not be after the end date.');
  const days = Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000) + 1;
  if (days > 92) throw new Error('Choose a range of up to 92 days.');
  return { from, to };
}

async function loadReportRange(options = {}) {
  if (reportState.loading) return;
  let range;
  try { range = reportRangeFromOptions(options); }
  catch (err) { reportState = { ...reportState, loading: false, error: err.message }; render(); return; }
  reportState = { ...reportState, loading: true, error: '', from: range.from, to: range.to };
  render();
  try {
    if (cloudMode) {
      const res = await cloud.rpc('pos_get_report', { p_from: range.from, p_to: range.to });
      if (!res?.ok) throw new Error(res?.error || 'Could not load the report.');
      reportState = {
        loaded: true, loading: false, error: '', from: res.from || range.from, to: res.to || range.to,
        orders: res.orders || [], loyaltyTransactions: res.loyaltyTransactions || [], replacements: res.replacements || []
      };
    } else {
      const replacements = (state.cards || []).filter(c => {
        if (!c.replacedFromCardNumber || !c.issuedAt) return false;
        const d = getEtDateKey(new Date(c.issuedAt));
        return d >= range.from && d <= range.to;
      }).map(c => ({ newCard: c.number, oldCard: c.replacedFromCardNumber, issuedAt: c.issuedAt, issuedBy: c.issuedBy || '' }));
      reportState = {
        loaded: true, loading: false, error: '', from: range.from, to: range.to,
        orders: state.orders || [], loyaltyTransactions: state.loyaltyTransactions || [], replacements
      };
    }
    render();
  } catch (err) {
    if (cloudMode && (err?.status === 401 || /AUTH_REQUIRED/i.test(err.message || ''))) {
      reportState = { ...reportState, loading: false };
      await handleCloudFailure(err);
      return;
    }
    reportState = { ...reportState, loaded: false, loading: false, error: err?.message || 'Could not load the report.' };
    render();
  }
}

function reportScopedOrders() {
  const from = reportState.from, to = reportState.to;
  return (reportState.orders || []).filter(o => {
    const d = o.businessDate || getEtDateKey(new Date(o.createdAt));
    return d >= from && d <= to;
  }).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
}

function exportReportCsv() {
  if (!reportState.loaded) { showToast('Load a report first.', 'error'); return; }
  const orders = reportScopedOrders();
  const dollars = c => (Number(c || 0) / 100).toFixed(2);
  const rows = [[
    'business_date', 'created_at', 'ref', 'status', 'cashier', 'payment', 'tier', 'order_type',
    'subtotal', 'service_charge', 'manual_discount', 'tax', 'tip', 'total',
    'loyalty_type', 'loyalty_card_ending', 'refunded_at', 'refunded_by', 'refund_reason', 'reconciled'
  ]];
  for (const o of orders) {
    rows.push([
      o.businessDate || '', o.createdAt || '', o.refCode || '', o.status || 'paid', o.cashier || '',
      o.paymentLabel || o.paymentMethod || '', o.tier || '', o.orderType || '',
      dollars(o.subtotalCents), dollars(o.serviceChargeCents), dollars(o.manualDiscountCents),
      dollars(o.taxCents), dollars(o.tipCents), dollars(o.totalCents),
      o.loyalty?.type || '', o.loyalty?.cardEnding || '', o.refundedAt || '', o.refundedBy || '',
      o.refundReason || '', o.reconciled ? 'yes' : 'no'
    ]);
  }
  downloadCsvFile(`saunz-sales-${reportState.from}_to_${reportState.to}.csv`, rows);
  showToast(`Sales CSV downloaded: ${orders.length} orders.`);
}

function exportCardsCsv() {
  const customers = new Map((state.customers || []).map(c => [c.id, c]));
  const rows = [[
    'card_number', 'status', 'punches', 'customer_id', 'last_name', 'phone_last4', 'batch',
    'issued_at', 'issued_by', 'completed_at', 'replaced_from', 'replaced_by', 'notes'
  ]];
  const cards = [...(state.cards || [])].sort((a, b) => a.number.localeCompare(b.number));
  for (const c of cards) {
    const customer = customers.get(c.customerId);
    rows.push([
      c.number, c.status, Number(c.punchCount) || 0, c.customerId || '', customer?.lastName || '',
      customer?.phoneLast4 || '', /^batch:/.test(c.notes || '') ? c.notes.slice(6) : '',
      c.issuedAt || '', c.issuedBy || '', c.completedAt || '', c.replacedFromCardNumber || '',
      c.replacedByCardNumber || '', c.notes || ''
    ]);
  }
  downloadCsvFile(`saunz-cards-all-${getEtDateKey()}.csv`, rows);
  showToast(`Card CSV downloaded: ${cards.length} cards.`);
}

/* ----------------------------- staff accounts ----------------------------- */

async function loadStaffList() {
  if (!cloudMode) return;
  staffState = { ...staffState, loading: true, error: '' };
  render();
  try {
    const [list, settings] = await Promise.all([
      cloud.rpc('pos_admin_list_staff', {}),
      cloud.authSettings().catch(() => null)
    ]);
    staffState = {
      loaded: true, loading: false, error: '',
      list: Array.isArray(list) ? list : [],
      autoConfirm: settings && typeof settings.mailer_autoconfirm === 'boolean' ? settings.mailer_autoconfirm : null
    };
    render();
  } catch (err) {
    if (err?.status === 401 || /AUTH_REQUIRED/i.test(err.message || '')) { await handleCloudFailure(err); return; }
    staffState = { ...staffState, loading: false, error: err?.message || 'Could not load staff accounts.' };
    render();
  }
}

function renderStaffView() {
  const list = staffState.list || [];
  const meId = cloudUser?.id;
  const autoBanner = staffState.autoConfirm === true
    ? '<div class="banner green" style="margin-bottom:12px"><strong>Staff accounts are ready.</strong> Email confirmation is OFF, so a new account can sign in immediately with the password you set.</div>'
    : staffState.autoConfirm === false
      ? '<div class="banner red" style="margin-bottom:12px"><strong>Email confirmation is currently ON in Supabase.</strong> New accounts can still be created, but the staff member must confirm the email link before first sign-in. For instant accounts, the owner should go to Supabase → Authentication → Sign In / Providers → Email → turn OFF “Confirm email” → Save, then reload this page.</div>'
      : '';
  const error = staffState.error ? `<div class="error-box" role="alert">${esc(staffState.error)}</div>` : '';
  const roleOptions = (selected, disabled) => ['cashier', 'manager', 'admin'].map(r =>
    `<option value="${r}" ${r === selected ? 'selected' : ''}>${r === 'admin' ? 'Admin — full control' : ROLE_LABELS[r]}</option>`).join('');
  const staffCards = list.map(s => {
    const self = s.id === meId;
    return `<div style="border:1px solid var(--line);border-radius:12px;padding:12px;margin-bottom:8px">
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;align-items:center">
        <div><strong>${esc(s.displayName || s.email || 'Staff')}</strong>${self ? ' <span class="mini-badge badge-green">You</span>' : ''}
          <div class="small-note">${esc(s.email || '')}</div></div>
        <span class="mini-badge ${s.active ? 'badge-green' : 'badge-red'}">${s.active ? 'Active' : 'Inactive'}</span>
      </div>
      <form data-form="staff-update" class="toolbar" style="margin-top:8px">
        <input type="hidden" name="userId" value="${esc(s.id)}">
        <input type="hidden" name="displayName" value="${esc(s.displayName || '')}">
        <select name="role" aria-label="Role for ${esc(s.email || '')}" ${self ? 'disabled' : ''}>${roleOptions(s.role, self)}</select>
        <label class="check-row"><input type="checkbox" name="active" ${s.active ? 'checked' : ''} ${self ? 'disabled' : ''}> Active</label>
        <button type="submit" class="btn outline small" ${self ? 'disabled' : ''}>Save role / status</button>
        ${self ? '<span class="small-note">Your own Admin account can’t be changed while signed in.</span>' : ''}
      </form>
    </div>`;
  }).join('');
  return `<div class="view-head">
    <div><p class="eyebrow">Admin only · live staff login</p><h2>Staff accounts</h2><p>Create Manager and Cashier accounts, give the client an Admin account, or deactivate staff who left.</p></div>
  </div>
  ${autoBanner}
  ${error}
  <section class="panel" style="margin-bottom:14px">
    <div class="section-title"><h4>Add a staff account</h4><span class="small-note">Supabase Auth email + password login</span></div>
    <form data-form="staff-create" class="form-grid">
      <div class="form-row-2">
        <label class="field"><span>Staff display name</span><input name="displayName" type="text" required maxlength="60" autocomplete="off" placeholder="e.g. Rahim — Cashier"></label>
        <label class="field"><span>Email for login</span><input name="email" type="email" required autocomplete="off" placeholder="staff@example.com"></label>
      </div>
      <div class="form-row-2">
        <label class="field"><span>Role</span><select name="role"><option value="manager">Manager — sale work, refunds, cards</option><option value="cashier">Cashier — sales only</option><option value="admin">Admin — full control</option></select></label>
        <label class="field"><span>Temporary password (minimum 8 characters)</span><input name="password" type="text" required minlength="8" autocomplete="off" spellcheck="false" placeholder="Give this password to the staff member"></label>
      </div>
      <label class="field"><span>Repeat the password</span><input name="password2" type="text" required minlength="8" autocomplete="off" spellcheck="false"></label>
      <div><button type="submit" class="btn" ${staffState.loading ? 'disabled' : ''}>Create and activate staff account</button></div>
    </form>
    <p class="small-note" style="margin-top:8px">Share the email and temporary password privately with the staff member. The password is never stored by this POS page. There is no in-app password reset yet—use Supabase → Authentication → Users if a password must be reset.</p>
  </section>
  <section class="panel">
    <div class="section-title"><h4>Staff accounts (${list.length})</h4><span class="small-note">${staffState.loading ? 'Loading…' : 'Live from Supabase'}</span></div>
    ${staffCards || (staffState.loading ? '<div class="empty-state">Loading staff accounts…</div>' : '<div class="empty-state">No staff profiles found.</div>')}
    <p class="small-note" style="margin-top:10px">Use Save role / status to promote, demote or deactivate an account. The last active Admin and your own Admin account are protected from accidental removal.</p>
  </section>`;
}

/* --------------------------- stock card batches --------------------------- */

function renderBatchesView() {
  const batches = batchSummaries(state.cards);
  const totalBatched = batches.reduce((n, b) => n + b.total, 0);
  const unissuedBatched = batches.reduce((n, b) => n + b.unissued, 0);
  const rows = batches.length ? `<div class="table-scroll"><table class="data-table">
    <thead><tr><th>Batch</th><th>Total</th><th>Unissued</th><th>Active</th><th>Completed</th><th>Lost</th><th>Print-ready</th></tr></thead>
    <tbody>${batches.map(b => `<tr>
      <td><strong>${esc(b.label)}</strong></td>
      <td>${b.total}</td><td>${b.unissued}</td><td>${b.active}</td><td>${b.completed}</td><td>${b.lost}</td>
      <td>${b.unissued > 0 ? `<button type="button" class="btn outline small" data-action="open-batch-print" data-label="${esc(b.label)}">Print-ready ZIP (${b.unissued} Unissued)</button>` : '<span class="small-note">No Unissued cards left to print</span>'}</td>
    </tr>`).join('')}</tbody>
  </table></div>` : `<div class="empty-state">No generated card batches yet. Generate a batch above to get print-ready card fronts.</div>`;
  return `<div class="view-head">
    <div><p class="eyebrow">Admin only · card stock</p><h2>Card batches</h2><p>Generate stock cards and download print-ready card files for the print shop, exactly like the old loyalty app.</p></div>
  </div>
  <div class="stat-grid" style="margin-bottom:14px">
    <div class="stat"><div class="stat-value">${batches.length}</div><div class="stat-label">Card batches</div></div>
    <div class="stat"><div class="stat-value">${totalBatched}</div><div class="stat-label">Cards in batches</div></div>
    <div class="stat"><div class="stat-value">${unissuedBatched}</div><div class="stat-label">Unissued in batches</div></div>
    <div class="stat"><div class="stat-value">${state.cards.filter(c => c.status === 'Unissued' && !/^batch:/.test(c.notes || '')).length}</div><div class="stat-label">Unbatched stock</div></div>
  </div>
  <section class="panel">
    <div class="section-title"><h4>Create a new batch of cards</h4><span class="small-note">1 to 500 cards per batch</span></div>
    <div class="banner" style="margin-bottom:12px"><strong>Card numbers work like keys.</strong> Send the downloaded ZIP files only to the print shop and delete them from your computer afterwards. Only print batches you intend to hand out as real loyalty cards. New cards are saved as Unissued stock for this POS.</div>
    <form data-form="generate-batch" class="form-grid">
      <div class="form-row-2">
        <label class="field"><span>Batch name (2–20 letters, numbers, - or _; no spaces)</span><input name="label" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" required minlength="2" maxlength="20" placeholder="e.g. B002"></label>
        <label class="field"><span>How many cards (1 to 500)</span><input name="count" type="number" inputmode="numeric" required min="1" max="500" step="1" placeholder="e.g. 50"></label>
      </div>
      <label class="check-row"><input type="checkbox" name="confirmed" required> I understand these are real Unissued loyalty cards and the card number files are keys—print only through a trusted print shop.</label>
      <div><button type="submit" class="btn big">Generate stock cards</button></div>
    </form>
  </section>
  <section class="panel" id="batchListSection" style="margin-top:14px">
    <div class="section-title"><h4>Print-ready card batches</h4><span class="small-note">Front PNG + list.csv in ZIP files</span></div>
    ${rows}
    <p class="small-note" style="margin-top:10px">After Generate, the new batch appears below—select it by its <strong>batch name</strong> and its <strong>Unissued count</strong>, then press Print-ready ZIP. Each ZIP contains print-ready card front PNGs named <code>&lt;batch&gt;-###-&lt;number&gt;-front.png</code> plus <code>list.csv</code>—<strong>only cards that are still Unissued</strong> in that batch are included, all together in one ZIP. Active, Completed and Lost cards are excluded. The existing card artwork and barcode are loaded from the original SAUNz loyalty app—internet is needed to prepare a ZIP.</p>
  </section>`;
}

function renderResetTestDataModal() {
  if (role !== 'admin') {
    return modalFrame('Admin only', '', `<div class="banner">Only an Admin can reset the data.</div><div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Close</button></div>`);
  }
  const cardCount = (state.cards || []).length;
  const customerCount = (state.customers || []).length;
  return modalFrame('Remove all data?', 'Admin only · use this before you hand the live POS to the client',
    `<div class="banner red" style="margin-bottom:10px"><strong>This cannot be undone.</strong> Every order, loyalty transaction, customer, card/batch and daily reference counter in the live cloud will be permanently deleted.</div>
    <ul class="small-note" style="margin:8px 0 10px 20px;line-height:1.6">
      <li><strong>Deleted:</strong> all orders and loyalty transactions (all dates)</li>
      <li><strong>Deleted:</strong> all customers (currently ${customerCount}) and all cards/batches (currently ${cardCount}, including Unissued cards)</li>
      <li><strong>Deleted:</strong> daily reference counters → next sale reference starts again from 1001</li>
      <li><strong>Kept:</strong> menu, categories, prices, flavors, specials, settings and staff accounts</li>
    </ul>
    <form data-form="reset-test-data" class="form-grid">
      <label class="field"><span>Type DELETE ALL DATA to confirm</span><input id="resetConfirmInput" name="confirm" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" required placeholder="DELETE ALL DATA"></label>
      <label class="check-row"><input type="checkbox" name="ack" required> I have made any backup I need and understand that this permanently deletes all listed data.</label>
      <div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Cancel</button><button type="submit" class="btn">Permanently remove all data</button></div>
    </form>`);
}

function renderBatchPrintModal() {
  const label = batchPrint.label;
  const cards = unissuedCardsForBatch(state.cards, label);
  if (!cards.length) {
    return modalFrame('Nothing to print', '', `<div class="banner">Batch “${esc(label)}” has no Unissued cards left. Active, Completed and Lost cards are not included in print-ready ZIP files.</div><div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Close</button></div>`);
  }
  return modalFrame(`Print-ready ZIP — ${label}`, `${cards.length} Unissued card${cards.length === 1 ? '' : 's'} · front PNG + list.csv in one ZIP`,
    `<div class="banner" style="margin-bottom:12px"><strong>All Unissued cards from this batch go in one ZIP.</strong> Cards already registered or completed/lost are never put in the print-ready ZIP. Send the ZIP only to the print shop. Card numbers work like keys. Delete the ZIP after printing.</div>
    <button type="button" class="btn big full" data-action="download-batch-zip" data-label="${esc(label)}" ${batchPrint.busy ? 'disabled' : ''}>${batchPrint.busy ? 'Preparing ZIP…' : `Download print-ready ZIP (${cards.length} Unissued)`}</button>
    <p id="batchPrintMsg" class="small-note" style="margin-top:8px;${batchPrint.error ? 'color:#8A1118;font-weight:700' : ''}" role="status">${esc(batchPrint.message || '')}</p>
    <div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal" ${batchPrint.busy ? 'disabled' : ''}>Close</button></div>`);
}

function loadCardFrontImage() {
  if (!cardFrontImagePromise) {
    cardFrontImagePromise = new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = () => {
        cardFrontImagePromise = null;
        reject(new Error('Could not load the card design from the old loyalty app. Check internet and try again.'));
      };
      img.src = CARD_FRONT_URL;
    });
  }
  return cardFrontImagePromise;
}

function batchRoundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

function batchDrawSpaced(ctx, text, centerX, y, spacing) {
  const widths = [];
  let total = 0;
  for (let i = 0; i < text.length; i++) {
    const w = ctx.measureText(text[i]).width;
    widths.push(w); total += w;
  }
  total += spacing * (text.length - 1);
  let x = centerX - total / 2;
  ctx.textAlign = 'left';
  for (let j = 0; j < text.length; j++) {
    ctx.fillText(text[j], x, y);
    x += widths[j] + spacing;
  }
}

/** Same card artwork/measurements as the old card-batch.html (1050×600, drawn at 2×). */
function drawCardFront(canvas, frontImg, number, formatted) {
  const BASE_W = 1050, BASE_H = 600, SCALE = 2;
  const BOX = { x: 350, y: 294, w: 663, h: 150, r: 16 };
  const CENTER_X = 681, BARS_Y = 308, BARS_H = 96, MODULE = 4, TEXT_Y = 431;
  canvas.width = BASE_W * SCALE; canvas.height = BASE_H * SCALE;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(frontImg, 0, 0, BASE_W, BASE_H);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(BOX.x - 4, BOX.y - 4, BOX.w + 8, BOX.h + 8);
  batchRoundRectPath(ctx, BOX.x + 1.5, BOX.y + 1.5, BOX.w - 3, BOX.h - 3, BOX.r);
  ctx.lineWidth = 3; ctx.strokeStyle = '#bbbbbb'; ctx.stroke();

  const tmp = document.createElement('canvas');
  JsBarcode(tmp, number, {
    format: 'CODE128', width: MODULE * SCALE, height: BARS_H * SCALE, margin: 0,
    displayValue: false, background: '#ffffff', lineColor: '#000000'
  });
  const bw = tmp.width / SCALE, bh = tmp.height / SCALE;
  const bx = Math.round((CENTER_X - bw / 2) * SCALE) / SCALE;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(tmp, bx, BARS_Y, bw, bh);
  ctx.imageSmoothingEnabled = true;
  ctx.fillStyle = '#111111';
  ctx.font = 'bold 26px Arial, Helvetica, sans-serif';
  ctx.textBaseline = 'alphabetic';
  batchDrawSpaced(ctx, formatted, CENTER_X, TEXT_Y, 4);
}

function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Could not create the image.')), 'image/png');
  });
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function setBatchPrintStatus(text, isError = false) {
  batchPrint.message = text;
  batchPrint.error = isError;
  const el = document.getElementById('batchPrintMsg');
  if (el) {
    el.textContent = text;
    el.style.color = isError ? '#8A1118' : '';
    el.style.fontWeight = isError ? '700' : '';
  }
}

async function buildBatchZip(label) {
  if (batchPrint.busy) return;
  const cards = unissuedCardsForBatch(state.cards, label);
  if (!cards.length) {
    setBatchPrintStatus('No Unissued cards are left in this batch. Nothing to print.', true);
    render();
    return;
  }
  if (typeof JSZip === 'undefined' || typeof JsBarcode === 'undefined') {
    setBatchPrintStatus('The ZIP/barcode library did not load. Check internet and reopen this dialog.', true);
    render();
    return;
  }
  batchPrint.busy = true; batchPrint.error = false; batchPrint.message = 'Preparing ZIP…';
  render();
  try {
    const frontImg = await loadCardFrontImage();
    const canvas = document.createElement('canvas');
    const zip = new JSZip();
    const csv = ['file,card_number_formatted,card_number,status'];
    for (let i = 0; i < cards.length; i++) {
      const n = cards[i];
      const formatted = formatCardNumber(n.number);
      drawCardFront(canvas, frontImg, n.number, formatted);
      const blob = await canvasToPngBlob(canvas);
      const seq = String(i + 1).padStart(3, '0');
      const fileName = `${label}-${seq}-${n.number}-front.png`;
      zip.file(fileName, blob);
      csv.push(`${fileName},${formatted},${n.number},${n.status}`);
      setBatchPrintStatus(`Drawing card ${i + 1} of ${cards.length}…`);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    zip.file('list.csv', csv.join('\r\n') + '\r\n');
    setBatchPrintStatus('Packing the ZIP file…');
    const out = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    triggerBlobDownload(out, `saunz-cards-${label}.zip`);
    batchPrint.message = `ZIP saved: ${cards.length} Unissued cards.`;
  } catch (err) {
    batchPrint.error = true;
    batchPrint.message = 'Failed: ' + (err && err.message ? err.message : err);
  }
  batchPrint.busy = false;
  render();
}

/* ----------------------------- menu manager ----------------------------- */

function itemsInCategory(categoryId) {
  return state.items.filter(i => i.categoryId === categoryId);
}

function renderMenuManager() {
  const specialCount = state.specials.length;
  const activeFlavors = state.flavors.filter(f => f.active).length;
  return `<div class="view-head">
    <div><p class="eyebrow">Admin only · changes save immediately</p><h2>Menu manager</h2><p>Add, edit, reorder, hide/show and customize everything your cashier sees.</p></div>
    <div class="toolbar">
      <button type="button" class="btn small outline" data-action="open-category">+ Category</button>
      <button type="button" class="btn small outline" data-action="open-item" data-id="">+ Item</button>
      <button type="button" class="btn small" data-action="open-special" data-id="">+ Special</button>
    </div>
  </div>
  <div class="banner" style="margin-bottom:12px">Editing prices or menu items never changes past receipts. Hidden items disappear from the cashier screen but remain in past orders. Blank electronic prices keep that item Cash-only until Admin fills them in.</div>
  <div class="stack">
    ${state.categories.map((cat, index) => {
      const rows = itemsInCategory(cat.id);
      return `<section class="panel ${cat.active ? '' : 'unavailable'}" style="${cat.active ? '' : 'opacity:.7'}">
        <div class="section-title">
          <h4>${esc(cat.name)} <span class="mini-badge ${cat.active ? 'badge-green' : 'badge-red'}">${cat.active ? 'visible' : 'hidden'}</span> <span class="mini-badge" style="background:#F4EDE4;color:#785D50">${rows.length} item${rows.length === 1 ? '' : 's'}</span></h4>
          <div class="toolbar">
            <button type="button" class="btn small outline" data-action="move-category" data-id="${esc(cat.id)}" data-dir="-1" ${index === 0 ? 'disabled' : ''} aria-label="Move ${esc(cat.name)} up">↑</button>
            <button type="button" class="btn small outline" data-action="move-category" data-id="${esc(cat.id)}" data-dir="1" ${index === state.categories.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(cat.name)} down">↓</button>
            <button type="button" class="btn small outline" data-action="edit-category" data-id="${esc(cat.id)}">Rename</button>
            <button type="button" class="btn small outline" data-action="toggle-category" data-id="${esc(cat.id)}">${cat.active ? 'Hide' : 'Show'}</button>
            <button type="button" class="btn small outline" data-action="open-item" data-id="" data-category="${esc(cat.id)}">+ Item</button>
          </div>
        </div>
        ${rows.length ? `<div class="table-scroll"><table class="data-table">
          <thead><tr><th>Item</th><th>Cash</th><th>Zelle / Cards / Cash App</th><th>Status</th><th></th></tr></thead>
          <tbody>${rows.map(item => `<tr style="${item.active ? '' : 'opacity:.55'}">
            <td><strong>${esc(item.name)}</strong>${item.description ? `<div class="small-note">${esc(item.description)}</div>` : ''}</td>
            <td>${item.cashPriceCents == null ? '—' : formatMoney(item.cashPriceCents)}</td>
            <td>${item.electronicPriceCents == null ? '<span class="mini-badge badge-amber">pending</span>' : formatMoney(item.electronicPriceCents)}</td>
            <td>${item.active ? '<span class="mini-badge badge-green">visible</span>' : '<span class="mini-badge badge-red">hidden</span>'}</td>
            <td style="white-space:nowrap"><button type="button" class="btn outline small" data-action="open-item" data-id="${esc(item.id)}">Edit</button> <button type="button" class="btn outline small" data-action="toggle-item" data-id="${esc(item.id)}">${item.active ? 'Hide' : 'Show'}</button></td>
          </tr>`).join('')}</tbody>
        </table></div>` : `<div class="small-note">No items here yet. Use “+ Item” to add one.</div>`}
      </section>`;
    }).join('')}

    <details>
      <summary>Flavor options — ${activeFlavors} active <span class="small-note">(Snow Conez: 23; Z-Creams classics: 2)</span></summary>
      <div class="toolbar" style="margin-bottom:8px"><button type="button" class="btn small outline" data-action="open-flavor" data-id="">+ Flavor</button></div>
      <div class="table-scroll"><table class="data-table">
        <thead><tr><th>Flavor</th><th>Group</th><th>Applies to</th><th>Status</th><th></th></tr></thead>
        <tbody>${state.flavors.map(f => `<tr style="${f.active ? '' : 'opacity:.55'}">
          <td><strong>${esc(f.name)}</strong></td><td>${esc(f.optionGroup)}</td><td>${esc(f.appliesTo)}</td>
          <td>${f.active ? '<span class="mini-badge badge-green">active</span>' : '<span class="mini-badge badge-red">hidden</span>'}</td>
          <td style="white-space:nowrap"><button type="button" class="btn outline small" data-action="open-flavor" data-id="${esc(f.id)}">Edit</button> <button type="button" class="btn outline small" data-action="toggle-flavor" data-id="${esc(f.id)}">${f.active ? 'Hide' : 'Show'}</button></td>
        </tr>`).join('')}</tbody>
      </table></div>
    </details>

    <details>
      <summary>Loyalty specials — ${specialCount} configured <span class="small-note">(old loyalty rules: 1 per meal/day, 1 punch per qualifying special, 10 → free)</span></summary>
      <div class="toolbar" style="margin-bottom:8px"><button type="button" class="btn small outline" data-action="open-special" data-id="">+ Special</button></div>
      <div class="table-scroll"><table class="data-table">
        <thead><tr><th>Special</th><th>Meal window</th><th>Final price</th><th>Components</th><th>Status</th><th></th></tr></thead>
        <tbody>${state.specials.map(s => `<tr style="${s.active ? '' : 'opacity:.55'}">
          <td><strong>${esc(s.name)}</strong></td><td>${esc(s.mealWindow)}</td><td>${formatMoney(s.priceCents)}</td><td>${esc(s.description)}</td>
          <td>${s.componentsStatus === 'pending-admin-config' ? '<span class="mini-badge badge-amber">details pending</span>' : '<span class="mini-badge badge-green">configured</span>'}</td>
          <td style="white-space:nowrap"><button type="button" class="btn outline small" data-action="open-special" data-id="${esc(s.id)}">Edit</button> <button type="button" class="btn outline small" data-action="toggle-special" data-id="${esc(s.id)}">${s.active ? 'Hide' : 'Show'}</button></td>
        </tr>`).join('')}</tbody>
      </table></div>
    </details>
  </div>`;
}

function renderItemModal() {
  const isNew = !modal.itemId;
  const item = isNew ? { id: '', name: '', categoryId: modal.categoryId || state.categories[0]?.id || '', description: '', cashPriceCents: null, electronicPriceCents: null, active: true, notes: '' } : findItem(state, modal.itemId);
  if (!item) return '';
  return modalFrame(isNew ? 'Add menu item' : `Edit ${item.name}`, 'Both prices are stored in cents; type dollars in the boxes.',
    `<form data-form="item" class="form-grid">
      <input type="hidden" name="id" value="${esc(item.id)}">
      <div class="form-row-2">
        <label class="field"><span>Item name</span><input name="name" type="text" required value="${esc(item.name)}"></label>
        <label class="field"><span>Category</span><select name="categoryId" required>${state.categories.map(c => `<option value="${esc(c.id)}" ${c.id === item.categoryId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
      </div>
      <label class="field"><span>Description (optional)</span><textarea name="description" rows="2">${esc(item.description || '')}</textarea></label>
      <div class="form-row-2">
        <label class="field"><span>Cash price ($)</span><input name="cash" type="number" min="0" step="0.01" inputmode="decimal" required value="${item.cashPriceCents == null ? '' : esc(centsToInput(item.cashPriceCents))}"></label>
        <label class="field"><span>Zelle / Cards / Cash App price ($)</span><input name="electronic" type="number" min="0" step="0.01" inputmode="decimal" value="${item.electronicPriceCents == null ? '' : esc(centsToInput(item.electronicPriceCents))}" placeholder="Leave blank if not confirmed"></label>
      </div>
      <label class="check-row"><input type="checkbox" name="active" ${item.active ? 'checked' : ''}> Visible on the cashier screen</label>
      <label class="field"><span>Internal note (optional)</span><input name="notes" type="text" value="${esc(item.notes || '')}"></label>
      <p class="small-note">Leave the electronic price blank for now if Head Office has not confirmed it. Cashiers can still sell the item for Cash; electronic payment will stay blocked until Admin fills it in.</p>
      <div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Cancel</button><button type="submit" class="btn">${isNew ? 'Add item' : 'Save changes'}</button></div>
    </form>`);
}

function categoryOptions(selectedId) {
  return state.categories.map(c => `<option value="${esc(c.id)}" ${c.id === selectedId ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
}

function renderCategoryModal() {
  const cat = modal.id ? findCategory(state, modal.id) : null;
  return modalFrame(cat ? 'Rename category' : 'Add category', 'Categories are the sections shown as tabs on the cashier screen.',
    `<form data-form="category" class="form-grid"><input type="hidden" name="id" value="${esc(cat?.id || '')}">
      <label class="field"><span>Category name</span><input name="name" type="text" required maxlength="40" value="${esc(cat?.name || '')}" placeholder="e.g. Desserts"></label>
      <div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Cancel</button><button type="submit" class="btn">${cat ? 'Save' : 'Add category'}</button></div>
    </form>`);
}

function flavorTargetOptions(current) {
  const groups = [];
  groups.push(`<optgroup label="An entire category">${state.categories.map(c => `<option value="category:${esc(c.id)}" ${current === `category:${c.id}` ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`);
  groups.push(`<optgroup label="One specific item">${state.items.map(i => `<option value="item:${esc(i.id)}" ${current === `item:${i.id}` ? 'selected' : ''}>${esc(i.name)} — ${esc(findCategory(state, i.categoryId)?.name || '')}</option>`).join('')}</optgroup>`);
  return groups.join('');
}

function renderFlavorEditModal() {
  const f = modal.flavorId ? state.flavors.find(x => x.id === modal.flavorId) : null;
  const current = f && f.targetId ? `${f.targetType}:${f.targetId}` : state.categories[0] ? `category:${state.categories[0].id}` : '';
  return modalFrame(f ? 'Edit flavor option' : 'Add flavor option', 'Flavors can apply to a whole category (e.g. all Snow Conez sizes) or one item.',
    `<form data-form="flavor" class="form-grid"><input type="hidden" name="id" value="${esc(f?.id || '')}">
      <label class="field"><span>Flavor / option name</span><input name="name" type="text" required maxlength="60" value="${esc(f?.name || '')}" placeholder="e.g. Mango"></label>
      <label class="field"><span>Applies to</span><select name="target" required>${flavorTargetOptions(current)}</select></label>
      <label class="field"><span>Option group label</span><input name="group" type="text" value="${esc(f?.optionGroup || 'Flavor')}" placeholder="Flavor"></label>
      <label class="check-row"><input type="checkbox" name="active" ${!f || f.active ? 'checked' : ''}> Active / selectable by cashier</label>
      <div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Cancel</button><button type="submit" class="btn">${f ? 'Save changes' : 'Add flavor'}</button></div>
    </form>`);
}

function renderSpecialModal() {
  const s = modal.id ? state.specials.find(x => x.id === modal.id) : null;
  return modalFrame(s ? 'Edit loyalty special' : 'Add loyalty special', 'Special is final price — the loyalty rules engine treats it as tax/service-charge exempt.',
    `<form data-form="special" class="form-grid"><input type="hidden" name="id" value="${esc(s?.id || '')}">
      <label class="field"><span>Special name</span><input name="name" type="text" required maxlength="80" value="${esc(s?.name || '')}" placeholder="e.g. $7 Breakfast Special"></label>
      <div class="form-row-2">
        <label class="field"><span>Meal window</span><select name="mealWindow">${['breakfast', 'lunch', 'dinner'].map(w => `<option value="${w}" ${s?.mealWindow === w ? 'selected' : ''}>${w[0].toUpperCase() + w.slice(1)}</option>`).join('')}</select></label>
        <label class="field"><span>Final price ($)</span><input name="price" type="number" min="0" step="0.01" required value="${s ? esc(centsToInput(s.priceCents)) : '7.00'}"></label>
      </div>
      <label class="field"><span>What the customer gets (components / description)</span><textarea name="description" rows="2">${esc(s?.description || '')}</textarea></label>
      <p class="small-note">Exact quantities and choices are intentionally editable. Update this text when the client confirms the recipe.</p>
      <div class="toolbar">
        <label class="check-row"><input type="checkbox" name="earnsPunch" ${!s || s.earnsPunch ? 'checked' : ''}> Earns 1 punch</label>
        <label class="check-row"><input type="checkbox" name="freeEligible" ${!s || s.freeMealEligible ? 'checked' : ''}> Free-meal eligible</label>
        <label class="check-row"><input type="checkbox" name="active" ${!s || s.active ? 'checked' : ''}> Active</label>
      </div>
      <div class="modal-actions"><button type="button" class="btn outline" data-action="close-modal">Cancel</button><button type="submit" class="btn">${s ? 'Save changes' : 'Add special'}</button></div>
    </form>`);
}

/* ------------------------------- settings ------------------------------- */

function renderSettingsView() {
  const s = state.settings;
  const t = s.tax;
  return `<div class="view-head"><div><p class="eyebrow">Admin only · changes save immediately</p><h2>Settings</h2><p>Tax, tips, discounts, order types and payment rules.</p></div></div>
  ${t.rates.standard.ratePercent === 0 ? `<div class="banner" style="margin-bottom:12px"><strong>Tax is not configured yet.</strong> The default rate is 0%. Ask the client's wife/accountant for the exact rate, taxable sections, tax base and whether cash is taxed, then enter it below.</div>` : ''}
  <form data-form="settings" class="stack">
    <section class="panel"><div class="section-title"><h4>Business on receipts</h4></div>
      <div class="form-grid">
        <div class="form-row-2"><label class="field"><span>Business name</span><input name="bizName" type="text" required value="${esc(s.business.name)}"></label><label class="field"><span>Phone</span><input name="bizPhone" type="text" value="${esc(s.business.phone)}"></label></div>
        <label class="field"><span>Address</span><input name="bizAddress" type="text" value="${esc(s.business.address)}"></label>
        <label class="field"><span>Receipt footer</span><input name="bizFooter" type="text" value="${esc(s.business.footer)}"></label>
      </div>
    </section>
    <section class="panel"><div class="section-title"><h4>Order types</h4></div>
      <div class="toolbar">
        <label class="check-row"><input type="checkbox" name="orderCounter" ${s.orderTypes.counter ? 'checked' : ''}> Counter</label>
        <label class="check-row"><input type="checkbox" name="orderTakeaway" ${s.orderTypes.takeaway ? 'checked' : ''}> Takeaway</label>
        <label class="check-row"><input type="checkbox" name="orderDineIn" ${s.orderTypes.dineIn ? 'checked' : ''}> Dine-in</label>
        <label class="check-row"><input type="checkbox" name="orderTable" ${s.orderTypes.tableNumber ? 'checked' : ''}> Ask for table number</label>
      </div>
      <p class="small-note">Counter / Takeaway are live at launch. Dine-in and Table number are off until Admin ticks them here.</p>
    </section>
    <section class="panel"><div class="section-title"><h4>Sales tax</h4></div>
      <div class="form-grid">
        <label class="check-row"><input type="checkbox" name="taxEnabled" ${t.enabled ? 'checked' : ''}> Charge sales tax (turn off only if the accountant confirms no taxable items)</label>
        <div class="form-row-2">
          <label class="field"><span>Tax name</span><input name="taxName" type="text" value="${esc(t.rates.standard.name)}"></label>
          <label class="field"><span>Standard rate (%)</span><input name="taxRate" type="number" min="0" max="30" step="0.001" value="${esc(t.rates.standard.ratePercent)}"></label>
        </div>
        <label class="check-row"><input type="checkbox" name="taxService" ${t.taxIncludesServiceCharge ? 'checked' : ''}> Calculate tax on the full electronic price including the non-cash service charge</label>
        <p class="small-note">If unticked, tax is calculated only on the base (cash) price. This is still pending the client's accountant confirmation.</p>
        <label class="check-row"><input type="checkbox" name="taxCash" ${t.applyToCash ? 'checked' : ''}> Apply sales tax to Cash orders too</label>
        <p class="small-note">Client earlier said tax only on Card/Zelle/Cash App; accountant should confirm before changing this.</p>
        <fieldset><legend>Which menu sections are taxable at the standard rate?</legend>
          <div class="toolbar">${state.categories.map(c => `<label class="check-row"><input type="checkbox" name="taxcat:${esc(c.id)}" ${t.categoryTaxClass[c.id] ? 'checked' : ''}> ${esc(c.name)}</label>`).join('')}</div>
        </fieldset>
        <p class="small-note">The $7 loyalty specials are always final $7: no tax and no service charge.</p>
      </div>
    </section>
    <section class="panel"><div class="section-title"><h4>Tips</h4></div>
      <div class="form-grid">
        <label class="check-row"><input type="checkbox" name="tipsEnabled" ${s.tips.enabled ? 'checked' : ''}> Allow optional tips in the computer app</label>
        <div class="form-row-2">
          <label class="field"><span>Tip preset percentages (comma separated)</span><input name="tipPresets" type="text" value="${esc(s.tips.presets.join(', '))}" placeholder="10, 15, 20"></label>
          <label class="check-row" style="align-items:center;margin-top:21px"><input type="checkbox" name="tipCustom" ${s.tips.allowCustom ? 'checked' : ''}> Allow a custom tip amount</label>
        </div>
        <p class="small-note">Tips are added after tax. The Chase POS Tips setting must stay OFF.</p>
      </div>
    </section>
    <section class="panel"><div class="section-title"><h4>Manual discounts</h4></div>
      <div class="toolbar">
        <label class="check-row"><input type="checkbox" name="discountEnabled" ${s.discounts.enabled ? 'checked' : ''}> Enable manual discounts</label>
        <label class="check-row"><input type="checkbox" name="discountPercent" ${s.discounts.allowPercent ? 'checked' : ''}> Allow percent off</label>
        <label class="check-row"><input type="checkbox" name="discountFixed" ${s.discounts.allowFixed ? 'checked' : ''}> Allow fixed dollar off</label>
        <label class="check-row"><input type="checkbox" name="discountCashier" ${s.discounts.cashierCanApply ? 'checked' : ''}> Cashier can apply (otherwise Manager/Admin only)</label>
      </div>
      <p class="small-note">Manual discounts are applied before tax. Whether that matches the accountant's tax rule must still be confirmed.</p>
    </section>
    <section class="panel"><div class="section-title"><h4>Payment methods → price tier</h4></div>
      <div class="table-scroll"><table class="data-table"><thead><tr><th>Payment method</th><th>Price tier</th><th>Label to choose in Chase</th></tr></thead><tbody>
        ${Object.entries(s.paymentMethods).map(([key, m]) => `<tr><td><strong>${esc(m.label)}</strong></td><td><select name="payTier:${esc(key)}">${['cash', 'electronic'].map(tier => `<option value="${tier}" ${m.tier === tier ? 'selected' : ''}>${tier === 'cash' ? 'Cash (first price)' : 'Electronic (second price)'}</option>`).join('')}</select></td><td>${esc(m.chaseLabel)}</td></tr>`).join('')}
      </tbody></table></div>
      <p class="small-note">The printed menu’s second price includes the non-cash service charge. Cash uses the first price. If Admin changes the mapping, the totals use the new tier immediately.</p>
    </section>
    ${cloudMode ? `<section class="panel" style="border:1px solid #E7B8B8;background:#FFF6F6;margin-bottom:14px"><div class="section-title"><h4>Danger zone — before client handover</h4></div><p class="small-note">Remove every order, loyalty transaction, customer, card/batch and reference counter from the live cloud. Menu, settings and staff accounts stay. This cannot be undone.</p><button type="button" class="btn" data-action="open-reset-test-data">Remove all data…</button></section>` : ''}
    <div class="modal-actions" style="justify-content:flex-start"><button type="submit" class="btn big">Save settings</button><span style="flex:1"></span>${cloudMode ? '<span class="small-note">Use the danger zone above only before handover.</span>' : '<button type="button" class="btn outline" data-action="reset-demo">Reset demo data</button>'}</div>
  </form>`;
}

/* ------------------------------ payment flow ------------------------------ */

async function markPaid() {
  const info = getBillInfo();
  if (!info.bill) { showToast(info.error || 'Bill is not valid.', 'error'); return; }
  if (!chaseConfirmed) { showToast('Confirm Chase approval first.', 'error'); return; }
  const bill = info.bill;
  const today = getEtDateKey();
  const next = getNextRef();
  const isFreeOrder = bill.totalCents === 0;
  if (cloudMode && !isFreeOrder && !cloudReservedRef) {
    showToast('The reference code was not reserved. Go back and reopen the payment screen.', 'error');
    return;
  }
  const lines = cart.map(line => {
    const priced = priceLineUnit(line, bill.tier);
    return {
      kind: line.kind, itemId: line.itemId, name: line.name, option: line.option || '',
      quantity: line.quantity, unitPriceCents: priced.unitPriceCents,
      baseUnitCents: priced.baseUnitCents, serviceChargeUnitCents: priced.serviceChargeUnitCents,
      lineTotalCents: priced.unitPriceCents * line.quantity,
      loyalty: line.loyalty ? { ...line.loyalty } : null
    };
  });
  const hasFreeMealLine = lines.some(l => l.loyalty?.mode === 'free');
  const order = {
    id: cloudMode ? makeUuid() : newId('order'),
    refCode: isFreeOrder ? (cloudMode ? '' : getNextFreeRef()) : String(next),
    chaseEntryRequired: !isFreeOrder,
    createdAt: new Date().toISOString(),
    businessDate: today,
    cashier: ROLE_LABELS[role],
    cashierRole: role,
    paymentMethod: isFreeOrder ? (hasFreeMealLine ? 'free' : 'nocharge') : paymentMethod,
    paymentLabel: isFreeOrder ? (hasFreeMealLine ? 'FREE meal' : 'No charge') : state.settings.paymentMethods[paymentMethod].label,
    tier: bill.tier,
    orderType: currentOrderType(),
    tableNumber: currentOrderType() === 'dineIn' && state.settings.orderTypes.tableNumber ? tableNumber : '',
    lines,
    subtotalCents: bill.subtotalCents,
    baseOnlyCents: bill.baseOnlyCents,
    serviceChargeCents: bill.serviceChargeCents,
    manualDiscountCents: bill.manualDiscountCents,
    taxLines: bill.taxLines,
    taxCents: bill.taxCents,
    tipCents: bill.tipCents,
    totalCents: bill.totalCents,
    status: 'paid',
    reconciled: false
  };
  if (cloudMode) {
    try {
      const boot = await cloud.rpc('pos_finalize_order', { p_order: order });
      applyCloudBootstrap(boot);
      const saved = state.orders.find(o => o.id === order.id);
      if (!saved) throw new Error('The order was saved but could not be found in the refreshed cloud state.');
      cloudReservedRef = null;
      cart = [];
      paymentMethod = 'cash';
      clearSaleAdjustments();
      modal = { type: 'receipt', orderId: saved.id };
      render();
    } catch (err) {
      chaseConfirmed = false;
      await handleCloudFailure(err);
    }
    return;
  }
  if (lines.some(l => l.loyalty)) {
    const loyaltyResult = applyLoyaltyForPaidOrder(state, order, new Date());
    if (!loyaltyResult.ok) {
      showToast(loyaltyResult.error || 'Loyalty check failed. Nothing was recorded.', 'error');
      render();
      return;
    }
    if (loyaltyResult.applied) {
      order.loyalty = {
        transactionId: loyaltyResult.transaction.id,
        type: loyaltyResult.transaction.type,
        cardEnding: loyaltyResult.card.number.slice(-4),
        punches: loyaltyResult.card.punchCount,
        cardStatus: loyaltyResult.card.status
      };
    }
  }
  state.orders.push(order);
  if (isFreeOrder) {
    state.counters.freeByDate = state.counters.freeByDate || {};
    state.counters.freeByDate[today] = (state.counters.freeByDate[today] || 1001) + 1;
    order.reconciled = true; // no Chase entry to reconcile
  } else {
    state.counters.refByDate[today] = next + 1;
  }
  save();
  cart = [];
  paymentMethod = 'cash';
  clearSaleAdjustments();
  modal = { type: 'receipt', orderId: order.id };
  render();
}

async function refundOrder(orderId, reason) {
  if (role !== 'admin' && role !== 'manager') { showToast('Only a Manager or Admin can refund a sale.', 'error'); return false; }
  const order = getOrder(orderId);
  if (!order) { showToast('Order not found.', 'error'); return false; }
  if (order.status === 'refunded') { showToast('This sale is already refunded.', 'error'); return false; }
  const now = new Date();
  if (getEtDateKey(new Date(order.createdAt)) !== getEtDateKey(now)) {
    showToast("Only today's sales can be refunded here.", 'error');
    return false;
  }
  const cleanReason = String(reason || '').replace(/\s+/g, ' ').trim();
  if (cleanReason.length < 3 || cleanReason.length > 100) { showToast('Enter a reason of 3 to 100 characters.', 'error'); return false; }
  if (cloudMode) {
    try {
      const boot = await cloud.rpc('pos_refund_order', { p_order_id: orderId, p_reason: cleanReason });
      applyCloudBootstrap(boot);
      modal = null;
      chaseConfirmed = false;
      render();
      showToast(`Full refund recorded for ${order.refCode}. Loyalty effect reversed where applicable.`);
      return true;
    } catch (err) {
      await handleCloudFailure(err);
      return false;
    }
  }
  const loyaltyResult = voidLoyaltyForOrder(state, order, { by: ROLE_LABELS[role], reason: cleanReason, now });
  if (!loyaltyResult.ok) {
    showToast(loyaltyResult.error || 'Loyalty reversal failed. Nothing was refunded.', 'error');
    render();
    return false;
  }
  order.status = 'refunded';
  order.refundedAt = now.toISOString();
  order.refundedBy = ROLE_LABELS[role];
  order.refundReason = cleanReason;
  if (loyaltyResult.applied && order.loyalty) {
    order.loyalty.reversed = true;
    order.loyalty.punches = loyaltyResult.card.punchCount;
    order.loyalty.cardStatus = loyaltyResult.card.status;
  }
  save();
  modal = null;
  chaseConfirmed = false;
  render();
  showToast(`Full refund recorded for ${order.refCode}. ${loyaltyResult.applied ? 'Loyalty effect reversed.' : ''}`);
  return true;
}

function receiptHtml(o) {
  const b = state.settings.business;
  const itemRows = o.lines.map(l => `<div class="rs-row"><div>${esc(l.quantity)} × ${esc(l.name)}${l.option ? `<div class="rs-item-note">${esc(l.option)}</div>` : ''}${l.loyalty ? `<div class="rs-item-note">${l.loyalty.mode === 'free' ? 'FREE meal reward — no punch added' : 'Loyalty special — earns 1 punch'}</div>` : ''}</div><div class="r">${formatMoney(l.lineTotalCents)}</div></div>`).join('');
  const taxRows = (o.taxLines || []).filter(t => t.taxCents).map(t => `<div class="rs-row"><div>${esc(t.name)} (${esc(t.ratePercent)}%)</div><div class="r">${formatMoney(t.taxCents)}</div></div>`).join('');
  return `<div class="receipt-sheet">
    ${o.status === 'refunded' ? '<div class="rs-center rs-small"><strong>*** REFUNDED — FULL SALE ***</strong></div>' : ''}
    <h2>${esc(b.name)}</h2>
    <div class="rs-center">${esc(b.address)}<br>${esc(b.phone)}</div>
    <div class="rs-rule"></div>
    <div class="rs-row"><div><strong>Order</strong></div><div><strong>${esc(o.refCode)}</strong></div></div>
    <div class="rs-row"><div>${esc(formatEtTime(o.createdAt, true))} ET</div><div>${esc(o.cashier)}</div></div>
    <div class="rs-row"><div>${esc(o.orderType === 'dineIn' ? 'Dine-in' + (o.tableNumber ? ' · Table ' + o.tableNumber : '') : o.orderType === 'takeaway' ? 'Takeaway' : 'Counter')}</div><div>${esc(o.paymentLabel)}</div></div>
    <div class="rs-rule"></div>
    <div class="rs-items">${itemRows}</div>
    <div class="rs-rule"></div>
    <div class="rs-row"><div>Items (cash menu value)</div><div class="r">${formatMoney(o.baseOnlyCents)}</div></div>
    ${o.serviceChargeCents ? `<div class="rs-row"><div>Non-cash service charge</div><div class="r">${formatMoney(o.serviceChargeCents)}</div></div>` : ''}
    ${o.manualDiscountCents ? `<div class="rs-row"><div>Manual discount</div><div class="r">−${formatMoney(o.manualDiscountCents)}</div></div>` : ''}
    ${taxRows || `<div class="rs-row"><div>Sales tax</div><div class="r">${formatMoney(o.taxCents)}</div></div>`}
    ${o.tipCents ? `<div class="rs-row"><div>Tip</div><div class="r">${formatMoney(o.tipCents)}</div></div>` : ''}
    <div class="rs-row rs-total"><div>PAID TOTAL</div><div class="r">${formatMoney(o.totalCents)}</div></div>
    ${o.chaseEntryRequired === false
      ? `<div class="rs-row"><div>Payment</div><div class="r">${esc(o.paymentLabel)} · no charge</div></div>`
      : `<div class="rs-row"><div>Paid by</div><div class="r">${esc(o.paymentLabel)} · Chase ref ${esc(o.refCode)}</div></div>`}
    <div class="rs-rule"></div>
    <div class="rs-center rs-small">Receipt copy from the SAUNz computer POS.<br>Your card payment receipt is provided by Chase POS.<br>${esc(b.footer)}</div>
  </div>`;
}

/* ------------------------------- events ------------------------------- */

function closeModal() {
  if (batchPrint.busy) { showToast('The ZIP is still being prepared. Please wait for it to finish.', 'error'); return; }
  if (modal?.type === 'batch-print') batchPrint = { label: '', partSize: 25, busy: false, message: '', error: false };
  modal = null; chaseConfirmed = false; cloudReservedRef = null; render();
}

function resetSale() {
  cart = [];
  clearSaleAdjustments();
  modal = null;
  cloudReservedRef = null;
  render();
  showToast('Order cleared.');
}

function openNewSaleIfNeeded() { view = 'sale'; }

async function onActionClick(event) {
  const el = event.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;

  if (action === 'cloud-signout') { void cloudSignOut(); return; }
  if (action === 'modal-backdrop') {
    if (event.target === el) closeModal();
    return;
  }
  if (action === 'close-modal') { closeModal(); return; }
  if (action === 'navigate') {
    view = el.dataset.view;
    if (view === 'sale') activeCategoryId = activeCategoryId || state.categories.find(c => c.active)?.id;
    if (view === 'reports') {
      render();
      await loadReportRange(reportState.loaded && reportState.from ? { from: reportState.from, to: reportState.to } : { preset: '7' });
      return;
    }
    if (view === 'staff') {
      render();
      await loadStaffList();
      return;
    }
    render();
    return;
  }
  if (action === 'report-preset') { await loadReportRange({ preset: el.dataset.preset }); return; }
  if (action === 'export-report-csv') { exportReportCsv(); return; }
  if (action === 'export-cards-csv') { exportCardsCsv(); return; }
  if (action === 'select-category') { activeCategoryId = el.dataset.category; render(); return; }
  if (action === 'add-item') {
    const item = findItem(state, el.dataset.id);
    if (!item || !item.active) return;
    const opts = flavorsForItem(state, item);
    if (opts.length) openFlavorModal(item);
    else { addCartItem(item); render(); }
    return;
  }
  if (action === 'choose-flavor') { chooseFlavor(el.dataset.itemId, el.dataset.flavor); return; }
  if (action === 'add-special') {
    const s = state.specials.find(x => x.id === el.dataset.id);
    if (!s || !s.active) return;
    const loy = currentLoyalty();
    if (!loy || !loy.ok || !loy.usable) { showToast('Scan an active loyalty card first. $7 specials are for cardholders.', 'error'); return; }
    if (!loy.window.open || loy.window.key !== s.mealWindow) { showToast('That special is not available in this meal window.', 'error'); return; }
    if (cart.some(l => l.kind === 'special')) { showToast('Only one $7 loyalty special per customer, per meal, per day.', 'error'); return; }
    if (loy.freeMealReady) {
      if (!loy.canRedeemFree) { showToast(loy.message, 'error'); return; }
      addSpecialToCart(s, 'free'); render(); return;
    }
    if (!loy.canEarn) { showToast(loy.message, 'error'); return; }
    addSpecialToCart(s, 'earn'); render(); return;
  }
  if (action === 'lookup-loyalty') {
    const input = document.getElementById('loyaltyCardInput');
    lookupLoyaltyCard(input?.value || ''); return;
  }
  if (action === 'remove-loyalty-card') {
    if (cart.some(l => l.kind === 'special')) { showToast('Remove the loyalty special from the order first.', 'error'); return; }
    attachedCardNumber = null; chaseConfirmed = false; render(); return;
  }
  if (action === 'open-register-loyalty') { modal = { type: 'register-loyalty', cardNumber: '' }; pendingFocusSelector = '#registerCardInput'; render(); return; }
  if (action === 'qty-minus') { changeQty(el.dataset.key, -1); render(); return; }
  if (action === 'qty-plus') { changeQty(el.dataset.key, 1); render(); return; }
  if (action === 'remove-line') { removeLine(el.dataset.key); render(); return; }
  if (action === 'clear-cart') { if (cart.length && confirm('Clear the current order?')) resetSale(); return; }
  if (action === 'select-payment') { paymentMethod = el.dataset.method; chaseConfirmed = false; modal = null; render(); return; }
  if (action === 'set-order-type') { orderType = el.dataset.type; render(); return; }

  if (action === 'open-tip') { modal = { type: 'tip' }; render(); return; }
  if (action === 'set-tip') {
    if (el.dataset.kind === 'none') tipState = { kind: 'none' };
    else tipState = { kind: 'percent', value: Number(el.dataset.value) };
    modal = null; chaseConfirmed = false; render(); return;
  }
  if (action === 'open-discount') { modal = { type: 'discount' }; render(); return; }
  if (action === 'clear-discount') { discountState = { kind: 'none', value: '' }; modal = null; chaseConfirmed = false; render(); return; }
  if (action === 'open-checkout') {
    const info = getBillInfo();
    if (!info.bill) { showToast(info.error || 'Cannot start checkout.', 'error'); return; }
    if (cloudMode) {
      try {
        cloudReservedRef = null;
        if (info.bill.totalCents > 0) {
          const reserved = await cloud.rpc('pos_reserve_reference', { p_free: false });
          if (!reserved?.ok || !reserved.refCode) throw new Error('Could not reserve a reference code.');
          cloudReservedRef = String(reserved.refCode);
        }
        modal = { type: 'checkout' }; chaseConfirmed = false; render();
      } catch (err) {
        cloudReservedRef = null;
        await handleCloudFailure(err);
      }
      return;
    }
    modal = { type: 'checkout' }; chaseConfirmed = false; render(); return;
  }
  if (action === 'mark-paid') { markPaid(); return; }
  if (action === 'print-receipt') { window.print(); return; }
  if (action === 'view-receipt') { modal = { type: 'receipt', orderId: el.dataset.orderId }; render(); return; }
  if (action === 'open-refund') { chaseConfirmed = false; modal = { type: 'refund', orderId: el.dataset.orderId }; render(); return; }
  if (action === 'open-replace') { modal = { type: 'replace-card', oldCardNumber: el.dataset.cardNumber }; render(); return; }
  if (action === 'open-batch-print') {
    batchPrint = { label: el.dataset.label || '', partSize: 25, busy: false, message: '', error: false };
    modal = { type: 'batch-print' }; render(); return;
  }
  if (action === 'download-batch-zip') {
    await buildBatchZip(el.dataset.label || batchPrint.label);
    return;
  }

  if (action === 'open-item') { modal = { type: 'item', itemId: el.dataset.id || '', categoryId: el.dataset.category || '' }; render(); return; }
  if (action === 'toggle-item') {
    const it = findItem(state, el.dataset.id); if (!it) return;
    it.active = !it.active; save(); render(); showToast(`${it.name} ${it.active ? 'is visible' : 'is hidden'}.`); return;
  }
  if (action === 'open-category') { modal = { type: 'category', id: '' }; render(); return; }
  if (action === 'edit-category') { modal = { type: 'category', id: el.dataset.id }; render(); return; }
  if (action === 'toggle-category') {
    const c = findCategory(state, el.dataset.id); if (!c) return;
    c.active = !c.active; save(); render(); showToast(`${c.name} ${c.active ? 'is visible' : 'is hidden'}.`); return;
  }
  if (action === 'move-category') {
    const idx = state.categories.findIndex(c => c.id === el.dataset.id);
    const dir = Number(el.dataset.dir);
    const j = idx + dir;
    if (idx < 0 || j < 0 || j >= state.categories.length) return;
    const [c] = state.categories.splice(idx, 1); state.categories.splice(j, 0, c); save(); render(); return;
  }
  if (action === 'open-flavor') { modal = { type: 'flavor-edit', flavorId: el.dataset.id || '' }; render(); return; }
  if (action === 'toggle-flavor') {
    const f = state.flavors.find(x => x.id === el.dataset.id); if (!f) return;
    f.active = !f.active; save(); render(); showToast(`${f.name} ${f.active ? 'is active' : 'is hidden'}.`); return;
  }
  if (action === 'open-special') { modal = { type: 'special', id: el.dataset.id || '' }; render(); return; }
  if (action === 'toggle-special') {
    const s = state.specials.find(x => x.id === el.dataset.id); if (!s) return;
    s.active = !s.active; save(); render(); showToast(`${s.name} ${s.active ? 'is active' : 'is hidden'}.`); return;
  }
  if (action === 'reset-demo') {
    if (cloudMode) { showToast('Demo reset is disabled in cloud mode.', 'error'); return; }
    if (!confirm('Reset all local demo data (menu edits, settings and orders) back to the original seed? This cannot be undone.')) return;
    localStorage.removeItem(STORAGE_KEY);
    location.reload();
    return;
  }
  if (action === 'open-reset-test-data') {
    if (!cloudMode || role !== 'admin') return;
    modal = { type: 'reset-test-data' };
    pendingFocusSelector = '#resetConfirmInput';
    render();
    return;
  }
}

async function onFormSubmit(event) {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();
  const kind = form.dataset.form;
  const fd = new FormData(form);
  try {
    if (kind === 'cloud-login') {
      await cloudDoLogin(String(fd.get('email') || ''), String(fd.get('password') || ''));
      return;
    }
    if (kind === 'report-range') {
      await loadReportRange({ from: String(fd.get('from') || ''), to: String(fd.get('to') || '') });
      return;
    }
    if (kind === 'staff-create') {
      if (!cloudMode || role !== 'admin') throw new Error('Only an Admin can create staff accounts.');
      const displayName = String(fd.get('displayName') || '').trim();
      const email = String(fd.get('email') || '').trim();
      const staffRole = String(fd.get('role') || '');
      const password = String(fd.get('password') || '');
      const password2 = String(fd.get('password2') || '');
      if (!displayName) throw new Error('Enter a staff display name.');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Enter a valid email address for login.');
      if (!['admin', 'manager', 'cashier'].includes(staffRole)) throw new Error('Choose a valid staff role.');
      if (password.length < 8) throw new Error('Use a temporary password of at least 8 characters.');
      if (password !== password2) throw new Error('The two passwords do not match.');
      try {
        const created = await cloud.signUpStaff(email, password, displayName);
        const newUser = created?.user || created;
        if (!newUser?.id) throw new Error('Supabase did not return the new user id. Check Authentication → Users, then reload this list.');
        await cloud.rpc('pos_admin_set_staff', { p_user_id: newUser.id, p_role: staffRole, p_active: true, p_display_name: displayName });
        await loadStaffList();
        if (created?.access_token) showToast(`Staff account created and activated: ${displayName} · ${ROLE_LABELS[staffRole]}. They can sign in now.`);
        else showToast(`Account created for ${email}, but email confirmation is ON. The staff member must confirm the Supabase email before first sign-in.`);
      } catch (err) { await handleCloudFailure(err); }
      return;
    }
    if (kind === 'staff-update') {
      if (!cloudMode || role !== 'admin') throw new Error('Only an Admin can update staff accounts.');
      const userId = String(fd.get('userId') || '');
      const staffRole = String(fd.get('role') || '');
      const active = fd.get('active') === 'on';
      const displayName = String(fd.get('displayName') || '').trim();
      if (!['admin', 'manager', 'cashier'].includes(staffRole)) throw new Error('Choose a valid staff role.');
      try {
        await cloud.rpc('pos_admin_set_staff', { p_user_id: userId, p_role: staffRole, p_active: active, p_display_name: displayName });
        await loadStaffList();
        showToast(`Staff account updated: ${displayName || 'account'} · ${ROLE_LABELS[staffRole]} · ${active ? 'Active' : 'Inactive'}.`);
      } catch (err) { await handleCloudFailure(err); }
      return;
    }
    if (kind === 'reset-test-data') {
      if (!cloudMode || role !== 'admin') throw new Error('Only an Admin can reset the live data.');
      const confirmText = String(fd.get('confirm') || '');
      if (confirmText !== 'DELETE ALL DATA') throw new Error('Type exactly DELETE ALL DATA to confirm. Nothing was deleted.');
      if (fd.get('ack') !== 'on') throw new Error('Tick the confirmation checkbox first. Nothing was deleted.');
      try {
        const res = await cloud.rpc('pos_reset_test_data', { p_confirm: confirmText });
        applyCloudBootstrap(res);
        reportState = { loaded: false, loading: false, error: '', from: '', to: '', orders: [], loyaltyTransactions: [], replacements: [] };
        cardLookup = { searched: false, lastName: '', phoneLast4: '' };
        cart = []; paymentMethod = 'cash'; cloudReservedRef = null; clearSaleAdjustments();
        view = 'settings'; modal = null; render();
        const rc = res.resetCounts || {};
        showToast(`All data removed (${rc.orders ?? 0} orders, ${rc.customers ?? 0} customers, ${rc.cards ?? 0} cards). Menu, settings and staff accounts kept.`);
      } catch (err) { await handleCloudFailure(err); }
      return;
    }
    if (kind === 'custom-tip') {
      const amount = String(fd.get('amount') || '').trim();
      if (amount === '') { showToast('Enter a tip amount first.', 'error'); return; }
      const cents = digitsToCents(amount);
      if (cents < 0) throw new Error('Tip cannot be negative.');
      tipState = { kind: 'fixed', cents }; modal = null; chaseConfirmed = false; render(); return;
    }
    if (kind === 'discount') {
      const pctRaw = String(fd.get('percent') || '').trim();
      const fixedRaw = String(fd.get('fixed') || '').trim();
      if (pctRaw && fixedRaw) { showToast('Use either percent or fixed amount, not both.', 'error'); return; }
      if (!pctRaw && !fixedRaw) { showToast('Enter a percent or a fixed amount.', 'error'); return; }
      if (pctRaw) {
        const pct = Number(pctRaw);
        if (!Number.isFinite(pct) || pct <= 0 || pct > 100) { showToast('Enter a percent between 0 and 100.', 'error'); return; }
        discountState = { kind: 'percent', value: pctRaw };
      } else {
        const cents = digitsToCents(fixedRaw);
        if (cents <= 0) { showToast('Enter a positive amount.', 'error'); return; }
        discountState = { kind: 'fixed', value: fixedRaw };
      }
      modal = null; chaseConfirmed = false; render(); return;
    }
    if (kind === 'refund') {
      if (!chaseConfirmed) {
        showToast('Tick the confirmation box after completing the refund in Chase.', 'error');
        return;
      }
      await refundOrder(String(fd.get('orderId') || ''), String(fd.get('reason') || ''));
      return;
    }
    if (kind === 'card-search') {
      const lastName = cleanLastName(fd.get('lastName'));
      const phoneLast4 = String(fd.get('phoneLast4') || '').trim();
      if (!lastName) throw new Error('Enter a valid last name (letters only, up to 40 characters).');
      if (!/^\d{4}$/.test(phoneLast4)) throw new Error('Enter exactly 4 digits for the phone number.');
      cardLookup = { searched: true, lastName, phoneLast4 };
      render();
      return;
    }
    if (kind === 'generate-batch') {
      const label = String(fd.get('label') || '').trim();
      const count = Number(String(fd.get('count') || '').trim());
      if (!/^[A-Za-z0-9_-]{2,20}$/.test(label)) throw new Error('The batch name must be 2 to 20 letters, numbers, - or _ (no spaces).');
      if (!Number.isInteger(count) || count < 1 || count > 500) throw new Error('Choose a number of cards from 1 to 500.');
      if (fd.get('confirmed') !== 'on') throw new Error('Tick the confirmation box before generating real card numbers.');
      if (cloudMode) {
        try {
          const res = await cloud.rpc('pos_generate_card_batch', { p_label: label, p_count: count });
          if (!res?.ok) throw new Error(res?.error || 'Could not generate the card batch.');
          applyCloudBootstrap(res);
          render();
          showToast(`Batch ${label} created with ${count} Unissued cards. Find it below by batch name and press Print-ready ZIP.`);
          setTimeout(() => document.getElementById('batchListSection')?.scrollIntoView({ block: 'start' }), 50);
        } catch (err) { await handleCloudFailure(err); }
        return;
      }
      const result = generateCardBatch(state, { label, count, by: ROLE_LABELS[role] });
      if (!result.ok) { showToast(result.error || 'Could not generate the card batch.', 'error'); return; }
      save();
      render();
      showToast(`Batch ${result.label} created with ${result.count} Unissued cards. Find it below by batch name and press Print-ready ZIP.`);
      setTimeout(() => document.getElementById('batchListSection')?.scrollIntoView({ block: 'start' }), 50);
      return;
    }
    if (kind === 'replace-card') {
      const oldNumber = String(fd.get('oldCardNumber') || '');
      const newNumber = String(fd.get('newCardNumber') || '');
      if (cart.some(l => l.loyalty?.cardNumber === oldNumber)) {
        throw new Error('This card is attached to the current order. Complete or clear that order first.');
      }
      if (cloudMode) {
        try {
          const res = await cloud.rpc('pos_replace_card', { p_old_card_number: oldNumber, p_new_card_number: newNumber });
          if (!res?.ok) { showToast(res?.error || 'Could not replace the card.', 'error'); return; }
          applyCloudBootstrap(res);
          if (attachedCardNumber === oldNumber) attachedCardNumber = null;
          modal = null; chaseConfirmed = false; render();
          showToast(`Old card ••${res.oldCardEnding || oldNumber.slice(-4)} is Lost. New card ••${String(res.newCard?.number || newNumber).slice(-4)} is Active with ${res.newCard?.punches ?? 'same'} punches.`);
        } catch (err) { await handleCloudFailure(err); }
        return;
      }
      const result = replaceLostCard(state, { oldCardNumber: oldNumber, newCardNumber: newNumber, by: ROLE_LABELS[role], now: new Date() });
      if (!result.ok) { showToast(result.error || 'Could not replace the card.', 'error'); return; }
      if (attachedCardNumber === oldNumber) attachedCardNumber = null;
      save(); modal = null; render();
      showToast(`Old card ••${result.oldCard.number.slice(-4)} is Lost. New card ••${result.newCard.number.slice(-4)} is Active with ${result.newCard.punchCount} punches.`);
      return;
    }
    if (kind === 'register-loyalty') {
      const payload = {
        cardNumber: String(fd.get('cardNumber') || ''),
        lastName: String(fd.get('lastName') || ''),
        phoneLast4: String(fd.get('phoneLast4') || '').trim()
      };
      if (cloudMode) {
        let result;
        try {
          result = await cloud.rpc('pos_register_card', { p_card_number: payload.cardNumber, p_last_name: payload.lastName, p_phone_last4: payload.phoneLast4, p_confirm_duplicate: false });
          if (!result?.ok && result?.code === 'duplicate') {
            const proceed = confirm(`${result.error}\n\nIssue another card anyway? This override will be recorded.`);
            if (!proceed) { showToast('Registration cancelled. Nothing was saved.', 'error'); return; }
            result = await cloud.rpc('pos_register_card', { p_card_number: payload.cardNumber, p_last_name: payload.lastName, p_phone_last4: payload.phoneLast4, p_confirm_duplicate: true });
          }
          if (!result?.ok) { showToast(result?.error || 'Could not register card.', 'error'); return; }
          applyCloudBootstrap(result);
          attachedCardNumber = result.card?.number || null;
          modal = null; chaseConfirmed = false; render();
          showToast(`Card ending ${String(result.card?.number || '').slice(-4)} activated for ${result.customer?.lastName || payload.lastName}.`);
        } catch (err) { await handleCloudFailure(err); }
        return;
      }
      let result = registerLoyaltyCard(state, { ...payload, confirmDuplicate: false }, new Date(), ROLE_LABELS[role]);
      if (!result.ok && result.code === 'duplicate') {
        const proceed = confirm(`${result.error}\n\nIssue another card anyway? This override will be recorded.`);
        if (!proceed) { showToast('Registration cancelled. Nothing was saved.', 'error'); return; }
        result = registerLoyaltyCard(state, { ...payload, confirmDuplicate: true }, new Date(), ROLE_LABELS[role]);
      }
      if (!result.ok) { showToast(result.error || 'Could not register card.', 'error'); return; }
      attachedCardNumber = result.card.number;
      save(); modal = null; chaseConfirmed = false; render();
      showToast(`Card ending ${result.card.number.slice(-4)} activated for ${result.customer.lastName}.`);
      return;
    }
    if (kind === 'item') {
      const id = String(fd.get('id') || '');
      const name = String(fd.get('name') || '').trim();
      const categoryId = String(fd.get('categoryId') || '');
      if (!name) throw new Error('Item name is required.');
      if (!findCategory(state, categoryId)) throw new Error('Choose a category.');
      const cashRaw = String(fd.get('cash') || '').trim();
      if (!cashRaw) throw new Error('Cash price is required.');
      const cash = digitsToCents(cashRaw);
      const electronicRaw = String(fd.get('electronic') || '').trim();
      const electronic = electronicRaw ? digitsToCents(electronicRaw) : null;
      if (electronic != null && electronic < cash) throw new Error('Electronic price cannot be lower than cash price.');
      const active = fd.get('active') === 'on';
      const fields = { name, categoryId, description: String(fd.get('description') || '').trim(), cashPriceCents: cash, electronicPriceCents: electronic, active, notes: String(fd.get('notes') || '').trim() };
      if (id) {
        const it = findItem(state, id); if (!it) throw new Error('Item not found.');
        Object.assign(it, fields);
        if (electronic != null && it.priceStatus === 'pending-second-price') it.priceStatus = 'confirmed';
      } else {
        const it = { id: newId('item'), priceStatus: electronic == null ? 'pending-second-price' : 'confirmed', ...fields };
        state.items.push(it);
      }
      save(); modal = null; render(); showToast(id ? 'Item saved.' : 'Item added.'); return;
    }
    if (kind === 'category') {
      const id = String(fd.get('id') || '');
      const name = String(fd.get('name') || '').trim();
      if (!name) throw new Error('Category name is required.');
      if (state.categories.some(c => c.id !== id && c.name.toLowerCase() === name.toLowerCase())) throw new Error('A category with that name already exists.');
      if (id) { const c = findCategory(state, id); if (!c) throw new Error('Category not found.'); c.name = name; }
      else { const c = { id: newId('cat'), name, active: true }; state.categories.push(c); state.settings.tax.categoryTaxClass[c.id] = null; }
      save(); modal = null; render(); showToast(id ? 'Category renamed.' : 'Category added.'); return;
    }
    if (kind === 'flavor') {
      const id = String(fd.get('id') || '');
      const name = String(fd.get('name') || '').trim();
      const target = String(fd.get('target') || '');
      const group = String(fd.get('group') || 'Flavor').trim() || 'Flavor';
      const active = fd.get('active') === 'on';
      if (!name) throw new Error('Flavor name is required.');
      const [targetType, targetId] = target.split(':');
      const targetName = targetType === 'category' ? findCategory(state, targetId)?.name : findItem(state, targetId)?.name;
      if (!targetName) throw new Error('Choose where the flavor applies.');
      const appliesTo = targetType === 'category' && targetName === 'Snow Conez' ? 'Snow Conez (all sizes)' : targetType === 'category' ? `${targetName} (all items)` : targetName;
      if (id) { const f = state.flavors.find(x => x.id === id); if (!f) throw new Error('Flavor not found.'); Object.assign(f, { name, optionGroup: group, appliesTo, targetType, targetId, active }); }
      else state.flavors.push({ id: newId('flavor'), name, optionGroup: group, appliesTo, targetType, targetId, active, notes: '' });
      save(); modal = null; render(); showToast(id ? 'Flavor saved.' : 'Flavor added.'); return;
    }
    if (kind === 'special') {
      const id = String(fd.get('id') || '');
      const name = String(fd.get('name') || '').trim();
      if (!name) throw new Error('Special name is required.');
      const mealWindow = String(fd.get('mealWindow') || 'breakfast');
      const price = digitsToCents(String(fd.get('price') || '').trim() || '0');
      const description = String(fd.get('description') || '').trim();
      const fields = { name, mealWindow, priceCents: price, description, earnsPunch: fd.get('earnsPunch') === 'on', freeMealEligible: fd.get('freeEligible') === 'on', active: fd.get('active') === 'on', includesTax: false, includesServiceCharge: false, componentsStatus: description ? 'configured' : 'pending-admin-config' };
      if (id) { const s = state.specials.find(x => x.id === id); if (!s) throw new Error('Special not found.'); Object.assign(s, fields); if (s.mealWindow !== mealWindow) s.id = `special-${mealWindow}-${Date.now().toString(36)}`; }
      else state.specials.push({ id: `special-${mealWindow}-${Date.now().toString(36)}`, ...fields, notes: '' });
      save(); modal = null; render(); showToast(id ? 'Special saved.' : 'Special added.'); return;
    }
    if (kind === 'settings') { saveSettings(fd); return; }
  } catch (err) {
    showToast(err.message || 'Could not save.', 'error');
  }
}

function saveSettings(fd) {
  const s = state.settings;
  const str = (name, fallback = '') => String(fd.get(name) ?? fallback).trim();
  s.business.name = str('bizName', s.business.name) || s.business.name;
  s.business.phone = str('bizPhone');
  s.business.address = str('bizAddress');
  s.business.footer = str('bizFooter');
  s.orderTypes.counter = fd.get('orderCounter') === 'on';
  s.orderTypes.takeaway = fd.get('orderTakeaway') === 'on';
  s.orderTypes.dineIn = fd.get('orderDineIn') === 'on';
  s.orderTypes.tableNumber = fd.get('orderTable') === 'on';
  if (!s.orderTypes.counter && !s.orderTypes.takeaway && !s.orderTypes.dineIn) {
    showToast('At least one order type must stay enabled.', 'error'); return;
  }
  s.tax.enabled = fd.get('taxEnabled') === 'on';
  s.tax.rates.standard.name = str('taxName', 'Sales tax') || 'Sales tax';
  const rate = Number(fd.get('taxRate'));
  if (!Number.isFinite(rate) || rate < 0 || rate > 30) { showToast('Enter a tax rate between 0 and 30%.', 'error'); return; }
  s.tax.rates.standard.ratePercent = rate;
  s.tax.taxIncludesServiceCharge = fd.get('taxService') === 'on';
  s.tax.applyToCash = fd.get('taxCash') === 'on';
  for (const c of state.categories) s.tax.categoryTaxClass[c.id] = fd.get(`taxcat:${c.id}`) === 'on' ? 'standard' : null;
  s.tips.enabled = fd.get('tipsEnabled') === 'on';
  const presets = String(fd.get('tipPresets') || '').split(',').map(x => Number(x.trim())).filter(x => Number.isFinite(x) && x >= 0 && x <= 100);
  s.tips.presets = presets;
  s.tips.allowCustom = fd.get('tipCustom') === 'on';
  s.discounts.enabled = fd.get('discountEnabled') === 'on';
  s.discounts.allowPercent = fd.get('discountPercent') === 'on';
  s.discounts.allowFixed = fd.get('discountFixed') === 'on';
  s.discounts.cashierCanApply = fd.get('discountCashier') === 'on';
  for (const [key, m] of Object.entries(s.paymentMethods)) {
    const tier = fd.get(`payTier:${key}`);
    if (tier === 'cash' || tier === 'electronic') m.tier = tier;
  }
  save(); render(); showToast('Settings saved.');
}

async function onChange(event) {
  const el = event.target.closest('[data-change]');
  if (!el) return;
  switch (el.dataset.change) {
    case 'role':
      if (cloudMode) return;
      role = el.value;
      if (!allowedViews().includes(view)) view = 'sale';
      try { sessionStorage.setItem(ROLE_KEY, role); } catch { /* ignore */ }
      modal = null; chaseConfirmed = false; render(); return;
    case 'chase-confirmed':
      chaseConfirmed = el.checked;
      // The refund modal has a text reason field; re-rendering would erase it.
      if (modal?.type !== 'refund') render();
      return;
    case 'reconcile': {
      const o = getOrder(el.dataset.orderId); if (!o) return;
      if (cloudMode) {
        try {
          const boot = await cloud.rpc('pos_set_reconciled', { p_order_id: o.id, p_value: el.checked });
          applyCloudBootstrap(boot);
          render();
        } catch (err) { await handleCloudFailure(err); }
        return;
      }
      o.reconciled = el.checked; save(); render(); return;
    }
    case 'table-number': tableNumber = el.value.replace(/[^\w -]/g, '').slice(0, 12); return;
    default: return;
  }
}

document.addEventListener('click', onActionClick);
document.addEventListener('submit', onFormSubmit);
document.addEventListener('change', onChange);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && modal) { closeModal(); return; }
  if (event.target?.id === 'loyaltyCardInput' && event.key === 'Enter') {
    event.preventDefault();
    lookupLoyaltyCard(event.target.value);
  }
  if (event.target?.id === 'registerCardInput' && event.key === 'Enter') {
    event.preventDefault();
    document.getElementById('registerLastNameInput')?.focus();
  }
});

/* ------------------------------ startup ------------------------------ */

async function cloudEnterAfterAuth() {
  let boot = await cloud.bootstrap();
  if (!boot?.ok) throw new Error(boot?.error || 'Could not load POS data.');
  if (!boot.config || !boot.config.settings) {
    if (cloudUser.role !== 'admin') {
      throw new Error('The POS has not been configured by an Admin yet. Ask an Admin to sign in and finish setup.');
    }
    const seed = await loadFreshSeed();
    await cloud.replaceConfig(configDocFromState(seed));
    boot = await cloud.bootstrap();
  }
  applyCloudBootstrap(boot);
  cloudLoginError = '';
  cloudReservedRef = null;
  modal = null;
  cart = [];
  chaseConfirmed = false;
  attachedCardNumber = null;
  view = 'sale';
  render();
}

async function cloudDoLogin(email, password) {
  if (cloudLoginBusy) return;
  cloudLoginBusy = true;
  cloudLoginError = '';
  render();
  try {
    await cloud.signIn(email, password);
    const who = await cloud.rpc('pos_whoami', {});
    if (!who?.ok) {
      await cloud.signOut().catch(() => {});
      cloudUser = null;
      cloudLoginBusy = false;
      cloudLoginError = who?.code === 'auth'
        ? 'This account is inactive. Ask an Admin to activate your staff profile.'
        : (who?.error || 'This account cannot use the POS.');
      render();
      return;
    }
    cloudUser = who.user;
    await cloudEnterAfterAuth();
    cloudLoginBusy = false;
  } catch (err) {
    try { await cloud.signOut(); } catch { /* ignore */ }
    cloudUser = null;
    cloudLoginBusy = false;
    cloudLoginError = err?.message || 'Sign in failed. Check the email and password.';
    render();
  }
}

async function cloudSignOut() {
  clearTimeout(cloudConfigTimer);
  cloudConfigTimer = null;
  try { await cloud.signOut(); } catch { /* already signed out */ }
  cloudUser = null;
  state = null;
  cloudLoginError = '';
  cloudLoginBusy = false;
  cloudReservedRef = null;
  modal = null;
  cart = [];
  chaseConfirmed = false;
  attachedCardNumber = null;
  cardLookup = { searched: false, lastName: '', phoneLast4: '' };
  reportState = { loaded: false, loading: false, error: '', from: '', to: '', orders: [], loyaltyTransactions: [], replacements: [] };
  staffState = { loaded: false, loading: false, error: '', list: [], autoConfirm: null };
  pendingFocusSelector = null;
  view = 'sale';
  render();
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
  }
}

async function init() {
  const params = new URLSearchParams(location.search);
  const cfg = window.SAUNZ_SUPABASE_CONFIG;
  const wantsCloud = !!cfg && params.get('local') !== '1'
    && (cfg.cloudByDefault === true || params.get('cloud') === '1');
  if (wantsCloud) {
    cloudMode = true;
    try {
      cloud = new CloudClient({ url: cfg.url, publishableKey: cfg.publishableKey, storage: window.localStorage });
    } catch (err) {
      cloudLoginError = err.message;
      render();
      return;
    }
    render();
    try {
      const user = await cloud.restore();
      if (user) {
        cloudUser = user;
        await cloudEnterAfterAuth();
      } else {
        cloudUser = null;
        render();
      }
    } catch (err) {
      cloudUser = null;
      cloudLoginError = err.message || 'Could not restore your session.';
      render();
    }
    registerServiceWorker();
    return;
  }
  let stored = null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) stored = JSON.parse(raw);
  } catch { stored = null; }
  if (stored && stored.version === 2 && stored.settings && stored.items && stored.categories &&
      Array.isArray(stored.cards) && Array.isArray(stored.customers) && Array.isArray(stored.loyaltyTransactions)) {
    state = stored;
  } else {
    state = await loadFreshSeed();
    save();
  }
  try { role = sessionStorage.getItem(ROLE_KEY) || 'admin'; } catch { role = 'admin'; }
  if (!DEMO_ROLES.includes(role)) role = 'admin';
  activeCategoryId = state.categories.find(c => c.active)?.id || null;
  render();

  registerServiceWorker();
}

init().catch((err) => {
  const app = document.getElementById('app');
  if (app) app.innerHTML = `<main class="main"><div class="panel"><h2>Could not start the POS</h2><p>${esc(err.message || String(err))}</p><p class="small-note">Serve this folder through a local web server (npm run serve) or GitHub Pages; opening app.js directly with file:// will not load the CSV data.</p></div></main>`;
});
