import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSeedState } from '../src/seed.js';
import { CloudClient, configDocFromState, stateFromBootstrap, CLOUD_SESSION_KEY } from '../src/cloud.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(here, '../data');
const seed = () => buildSeedState({
  menuCsv: fs.readFileSync(path.join(dataDir, 'menu-items.csv'), 'utf8'),
  flavorsCsv: fs.readFileSync(path.join(dataDir, 'flavors.csv'), 'utf8'),
  specialsCsv: fs.readFileSync(path.join(dataDir, 'special-meals.csv'), 'utf8')
});

test('config document sends only editable config, not orders/customers/cards', () => {
  const s = seed();
  s.orders.push({ id: 'test' });
  const doc = configDocFromState(s);
  assert.deepEqual(Object.keys(doc).sort(), ['categories', 'flavors', 'items', 'mealWindows', 'settings', 'specials']);
  assert.equal(doc.orders, undefined);
  assert.equal(doc.customers, undefined);
  assert.equal(doc.cards, undefined);
});

test('bootstrap converts to prototype state shape', () => {
  const s = seed();
  const doc = configDocFromState(s);
  const boot = { ok: true, me: { id: 'u1', role: 'admin', displayName: 'Owner' }, businessDate: '2026-12-20', config: doc, customers: s.customers, cards: s.cards, loyaltyTransactions: [], orders: [], counters: { refByDate: { '2026-12-20': 1001 }, freeByDate: {} } };
  const out = stateFromBootstrap(boot);
  assert.equal(out.items.length, 35);
  assert.equal(out.cards.length, 10);
  assert.equal(out.customers.length, 5);
  assert.equal(out.mealWindows.length, 3);
  assert.equal(out.settings.business.name, 'SAUNz Snack Shack');
  assert.equal(out.cloud.me.role, 'admin');
});

test('bootstrap throws CONFIG_NOT_READY before config upload', () => {
  assert.throws(() => stateFromBootstrap({ ok: true, config: {}, customers: [], cards: [] }), err => err.code === 'CONFIG_NOT_READY');
});

class MemoryStorage {
  constructor() { this.map = new Map(); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
}

test('CloudClient signs in with published key, stores session, and calls RPC with Bearer token', async () => {
  const storage = new MemoryStorage();
  const calls = [];
  const fakeFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/auth/v1/token')) {
      return new Response(JSON.stringify({ access_token: 'ACCESS123', refresh_token: 'REFRESH123', expires_in: 3600, user: { id: 'u1', email: 'owner@example.com' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/rest/v1/rpc/pos_whoami')) {
      return new Response(JSON.stringify({ ok: true, user: { id: 'u1', role: 'admin', displayName: 'Owner' } }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  const client = new CloudClient({ url: 'https://example.supabase.co/', publishableKey: 'sb_publishable_test', storage, fetchImpl: fakeFetch });
  assert.equal(client.url, 'https://example.supabase.co');
  const session = await client.signIn('owner@example.com', 'secret-password');
  assert.equal(session.accessToken, 'ACCESS123');
  assert.ok(storage.getItem(CLOUD_SESSION_KEY).includes('ACCESS123'));
  const user = await client.restore();
  assert.equal(user.role, 'admin');
  assert.equal(calls[0].options.headers.apikey, 'sb_publishable_test');
  assert.equal(calls[0].options.body, JSON.stringify({ email: 'owner@example.com', password: 'secret-password' }));
  const rpcCall = calls.find(c => c.url.includes('/rest/v1/rpc/pos_whoami'));
  assert.equal(rpcCall.options.headers.Authorization, 'Bearer ACCESS123');
  assert.equal(rpcCall.options.headers.apikey, 'sb_publishable_test');
});

test('CloudClient sends p_doc body for replaceConfig and throws server error message', async () => {
  const calls = [];
  const fakeFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/rest/v1/rpc/pos_replace_config')) return new Response(JSON.stringify({ message: 'FORBIDDEN: role cashier cannot do this' }), { status: 403 });
    return new Response('{}', { status: 200 });
  };
  const client = new CloudClient({ url: 'https://example.supabase.co', publishableKey: 'sb_publishable_test', fetchImpl: fakeFetch });
  client.session = { accessToken: 'ACCESS123', refreshToken: '', expiresAt: Date.now() + 3600000 };
  await assert.rejects(() => client.replaceConfig({ settings: {} }), /FORBIDDEN/);
  const call = calls.find(c => c.url.includes('pos_replace_config'));
  assert.deepEqual(JSON.parse(call.options.body), { p_doc: { settings: {} } });
});
